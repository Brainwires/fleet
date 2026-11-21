// The update run: one machine at a time, over ports (pools, remote, clock, store, status, peers,
// events), every step logged. Pure: no Deno API; lib/deno-updates.ts supplies the ports.
//
//  0 preflight   config, lock, exclusivity, fresh status, ssh + host key (boot-id), baseline, disk
//  1 hold        first wait, unheld, for the busy plugins that aren't the pools' own (a host's
//                busy.d, its guests) up to the drain cap; then hold every listed pool for as long
//                as the rest of the run can take (the drain left, the install, the boot wait when
//                the policy may restart, verify, a margin), self-expiring; pools already paused are
//                noted and never resumed by this run
//  2 drain       poll pool status and the busy plugins every 15 s, up to the cap or the window's
//                end; still busy then: `deferred-busy`; a job is never stopped
//  3 final-check still idle, still free, the pause still in force with enough time left; the
//                failed units are read again, so the "before" set is the one just before install
//  4 install     detached on the host, polled, 60 min cap; survives an ssh drop and a Fleet
//                restart (re-attached from update-run.json); a failure never reboots, goes to 7
//  5 reboot      only if required or asked and the policy allows; step 3 again first
//  6 wait-boot   the boot id changes and ssh answers (15 min, Windows 45); else `host-down`, a bad
//                alert, no second reboot
//  7 verify      system state, no new failed unit, docker, mounts, verify.d, reach list, slots
//                ready, macOS's Xcode iOS platform; else `verify-failed` and a bad alert
//  8 resume      the pools this run paused (not ones paused before it)
//  9 report      audit line, events, a fresh status
//
// However a run ends (success, deferred, aborted, cancelled, a failed install or verify, a host
// that stays down, a port that throws) it releases its own holds before the report: only a pause
// whose reason is still this run's `fleet-update:<runId>` is lifted, so a pause someone else put
// in its place is never touched. The hold's expiry is only the safety net for a Fleet that dies;
// after a restart `reconcileHolds` lifts every Fleet hold no run in flight owns.
//
// A machine with no pools (a `server`) skips the hold, the pool half of the drain, and the resume;
// its drain and final check run only its busy plugins (none by default). Cancel is accepted
// through step 3 and resumes the pools; after that it is refused.
//
// A restart run (`action: "restart"`) installs nothing: preflight finds it due only when the host
// says a restart is required, then hold, drain, the final check, the reboot (policy `if-needed`),
// the boot wait, verify and resume as above. Install runs started on their own (`autoInstall`)
// use policy `never`, so a needed restart ends them `reboot-pending` with the pools resumed.

import { holdPoolCommand, holdReason, type PoolPaths, resumeHoldCommand } from "../controls.ts";
import { redactText } from "../redact.ts";
import { busyReason, checkBusy } from "./busy.ts";
import { canInstall } from "./config.ts";
import { checkExclusive } from "./exclusive.ts";
import {
  type AuditEntry,
  type BusyPluginName,
  CANCELLABLE_STEPS,
  clampTail,
  clampText,
  type Clock,
  MAX_NAMES,
  MAX_REASON_LEN,
  parseBootId,
  parseResultDoc,
  parseVerifyDoc,
  type PeersPort,
  type PoolsPort,
  type RebootPolicy,
  type RemotePort,
  type RemoteResult,
  type RemoteVerb,
  RUN_ID,
  type RunAction,
  type RunEvents,
  type RunHold,
  type RunOrigin,
  type RunOutcome,
  type RunRecord,
  type RunStep,
  type StatusPort,
  type StepLog,
  type TelemetryPort,
  type UpdateMode,
  type UpdatesConfig,
  type UpdatesMachine,
  type UpdatesStore,
  type VerifyDoc,
} from "./model.ts";

const MIN = 60_000;
/** Drain, install and boot polls this often. */
export const POLL_MS = 15_000;
/** An install may run this long. */
export const INSTALL_CAP_MS = 60 * MIN;
/** Waiting for the host after a reboot. */
export const BOOT_WAIT_MS = 15 * MIN;
export const BOOT_WAIT_WINDOWS_MS = 45 * MIN;
/** A hold covers the time the rest of the run can take plus this. */
export const HOLD_MARGIN_MS = 15 * MIN;
/** A gate verb's time limit (the install verb only starts the detached install). */
export const VERB_TIMEOUT_MS = 60_000;
/** A `result` document may predate the install request by this much (clock skew). */
export const RESULT_SKEW_MS = 5 * MIN;
/** Verify (and the slots' watchdog pass) gets this long. */
export const VERIFY_MARGIN_MS = 15 * MIN;
/** The busy plugins waited for before any pool is held: none of them is the held pools' own work. */
export const UNHELD_BUSY_PLUGINS: readonly BusyPluginName[] = ["remote", "local-vms"];
/** A Fleet hold's pause reason. */
const FLEET_HOLD = /^fleet-update:[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;

/** What the orchestrator runs over. */
export interface OrchestratorDeps {
  readonly config: UpdatesConfig;
  /** The pool commands' programs (`null`: no runner scheduler; machines with pools are refused). */
  readonly paths: PoolPaths | null;
  readonly pools: PoolsPort;
  readonly remote: RemotePort;
  readonly clock: Clock;
  readonly store: UpdatesStore;
  readonly status: StatusPort;
  readonly peers: PeersPort;
  readonly telemetry: TelemetryPort | null;
  readonly events: RunEvents;
  /** A fresh run id (tests pass a fixed one). */
  readonly newRunId?: (machine: string, now: number) => string;
}

/** A request for a run (Update now, a schedule, or an approved agent request). */
export interface RunRequest {
  readonly machine: string;
  readonly origin: RunOrigin;
  /**
   * `install` (the default) or `restart`: no install, only the restart of a machine whose restart
   * is pending (policy `if-needed`; nothing to do when none is required), then verify and resume.
   */
  readonly action?: RunAction;
  /** Defaults to the machine's `install`. */
  readonly mode?: UpdateMode;
  /** Defaults to the machine's `reboot`. */
  readonly reboot?: RebootPolicy;
  /** Defaults to the machine's `drainCapMinutes`. */
  readonly drainCapMinutes?: number;
  /** The maintenance window's end (ms); `null` / absent for Update now. */
  readonly windowEnd?: number | null;
}

/** `start`'s answer. */
export type StartResult =
  | { readonly ok: true; readonly runId: string; readonly done: Promise<RunRecord> }
  | { readonly ok: false; readonly reason: string };

/** `cancel`'s answer. */
export type CancelResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const defaultRunId = (machine: string, now: number) =>
  `${machine.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 40)}-${now.toString(36)}-${
    Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, "0")
  }`;

/** The boot wait for a machine. */
export const bootWaitMs = (m: UpdatesMachine) =>
  m.os === "windows" ? BOOT_WAIT_WINDOWS_MS : BOOT_WAIT_MS;

/**
 * How long the pools must still be held from `from` on: the install's cap (an install run, from
 * the final check), the boot wait (when the policy may restart), and verify.
 */
export function workBudgetMs(
  rec: Pick<RunRecord, "action" | "reboot">,
  m: UpdatesMachine,
  from: "final-check" | "reboot",
): number {
  const install = from === "final-check" && (rec.action ?? "install") === "install"
    ? INSTALL_CAP_MS
    : 0;
  const boot = rec.reboot === "never" ? 0 : bootWaitMs(m);
  return install + boot + VERIFY_MARGIN_MS;
}

/**
 * A hold's length in seconds, taken at `now`: the drain left until `drainDeadline`, the work after
 * it ({@linkcode workBudgetMs}) and {@linkcode HOLD_MARGIN_MS}. Never a fixed length: the hold is
 * only the safety net for a Fleet that dies, since every run releases its holds when it ends.
 */
export function holdSeconds(
  rec: Pick<RunRecord, "action" | "reboot">,
  m: UpdatesMachine,
  now: number,
  drainDeadline: number,
): number {
  const ms = Math.max(0, drainDeadline - now) + workBudgetMs(rec, m, "final-check") +
    HOLD_MARGIN_MS;
  return Math.max(60, Math.ceil(ms / 1000));
}

/** The units failed after the update that weren't failed before it (each `before` set counts). */
export function newFailedUnits(
  before: readonly string[],
  after: readonly string[],
): string[] {
  const was = new Set(before);
  return [...new Set(after)].filter((u) => !was.has(u));
}

/** Two "before" sets as one (the preflight's and the one read just before the install). */
export function mergeFailedUnits(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].slice(0, 2 * MAX_NAMES);
}

/** A pool whose Fleet hold `reconcileHolds` lifted (or couldn't). */
export interface ReconciledHold {
  readonly pool: string;
  /** The configured machine the pool belongs to. */
  readonly machine: string;
  /** The run id in the pause's reason. */
  readonly runId: string;
}

/** `reconcileHolds`'s answer. */
export interface ReconcileResult {
  readonly resumed: readonly ReconciledHold[];
  readonly failed: readonly ReconciledHold[];
}

/** The update orchestrator: at most one run at a time. */
export class UpdateOrchestrator {
  #deps: OrchestratorDeps;
  #run: Run | null = null;

  constructor(deps: OrchestratorDeps) {
    this.#deps = deps;
  }

  /** The run in flight in this process, if any. */
  current(): RunRecord | null {
    return this.#run?.rec ?? null;
  }

  /** Start a run (refused when the machine can't update, the lock is taken or a peer forbids). */
  async start(req: RunRequest): Promise<StartResult> {
    const d = this.#deps;
    const machine = d.config.machines.find((m) => m.id === req.machine);
    if (!machine) return { ok: false, reason: `"${clampText(req.machine, 64)}" isn't configured.` };
    if (!canInstall(machine)) {
      return {
        ok: false,
        reason: machine.self
          ? `${machine.id} is the machine Fleet runs on: notify only, no install.`
          : `${machine.id} installs nothing (install: none).`,
      };
    }
    if (machine.pools.length > 0 && !d.paths) {
      return { ok: false, reason: "Holding pools needs the runner scheduler's pool commands." };
    }
    if (this.#run) return { ok: false, reason: "An update is already running." };
    const active = await d.store.readRun();
    const verdict = checkExclusive(machine, d.config, await d.peers.facts(), active);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    const now = d.clock.now();
    const id = (d.newRunId ?? defaultRunId)(machine.id, now);
    if (!RUN_ID.test(id)) return { ok: false, reason: "bad run id" };
    const mode = req.mode ?? (machine.install === "all" ? "all" : "security");
    const action = req.action ?? "install";
    const rec: RunRecord = {
      v: 1,
      id,
      machine: machine.id,
      origin: req.origin,
      action,
      mode,
      // A restart run restarts only when a restart is required.
      reboot: action === "restart" ? "if-needed" : req.reboot ?? machine.reboot,
      drainCapMinutes: req.drainCapMinutes ?? machine.drainCapMinutes,
      windowEnd: req.windowEnd ?? null,
      startedAt: now,
      step: "preflight",
      stepAt: now,
      holds: [],
      bootId: null,
      baseline: null,
      installAt: null,
      installOk: null,
      rebootNeeded: false,
      rebooted: false,
      steps: [],
      outcome: null,
      keptHolds: [],
    };
    if (!await d.store.claimRun(rec)) {
      return { ok: false, reason: "Another update is in flight; one runs at a time." };
    }
    const run = new Run(d, machine, rec);
    this.#run = run;
    const done = run.go("preflight").finally(() => {
      if (this.#run === run) this.#run = null;
    });
    return { ok: true, runId: id, done };
  }

  /**
   * After a Fleet restart: pick up update-run.json's run. Before the install nothing was
   * installed, so this run's holds are resumed and it ends `aborted`; from the install on it
   * continues where it was (the install is polled, never started twice; no second reboot).
   */
  async reattach(): Promise<Promise<RunRecord> | null> {
    const d = this.#deps;
    if (this.#run) return null;
    const rec = await d.store.readRun();
    if (!rec) return null;
    const machine = d.config.machines.find((m) => m.id === rec.machine);
    const run = new Run(d, machine ?? null, rec);
    this.#run = run;
    const from: RunStep | "restart-early" = CANCELLABLE_STEPS.includes(rec.step)
      ? "restart-early"
      : rec.step;
    return run.go(from).finally(() => {
      if (this.#run === run) this.#run = null;
    });
  }

  /** Cancel the run in flight: accepted through step 3 (final check), refused after it. */
  cancel(runId: string): CancelResult {
    const run = this.#run;
    if (!run || run.rec.id !== runId) return { ok: false, reason: "That run isn't in flight." };
    if (!CANCELLABLE_STEPS.includes(run.rec.step)) {
      return {
        ok: false,
        reason: "The install has started; a run can't be cancelled after the final check.",
      };
    }
    run.requestCancel();
    return { ok: true };
  }

  /**
   * Lift every Fleet hold (a pause whose reason is `fleet-update:<runId>`) on the configured pools
   * that no run in flight owns: after a Fleet restart, a run that died between its hold and its
   * release leaves one until it expires. Any other pause (a person's, a base swap's) is left alone,
   * and so is the hold of the run in flight (this process's, or update-run.json's while it is
   * picked up).
   */
  async reconcileHolds(): Promise<ReconcileResult> {
    const d = this.#deps;
    const resumed: ReconciledHold[] = [];
    const failed: ReconciledHold[] = [];
    if (!d.paths) return { resumed, failed };
    const live = new Set<string>();
    if (this.#run) live.add(holdReason(this.#run.rec.id));
    const file = await d.store.readRun().catch(() => null);
    if (file) live.add(holdReason(file.id));
    const owner = new Map<string, string>();
    for (const m of d.config.machines) {
      for (const p of m.pools) if (!owner.has(p)) owner.set(p, m.id);
    }
    for (const [pool, machine] of owner) {
      const s = await d.pools.state(pool).catch(() => null);
      const reason = s?.pause?.reason ?? "";
      if (!FLEET_HOLD.test(reason) || live.has(reason)) continue;
      // Re-checked right before the resume: only a hold still Fleet's and still unowned is lifted.
      if (this.#run && holdReason(this.#run.rec.id) === reason) continue;
      const hold = { pool, machine, runId: reason.slice("fleet-update:".length) };
      const built = resumeHoldCommand(pool, d.paths);
      const r = built.ok
        ? await d.pools.run(built.command).catch(() => ({ code: -1, output: "" }))
        : { code: -1, output: "" };
      (r.code === 0 ? resumed : failed).push(hold);
    }
    return { resumed, failed };
  }
}

type Next = RunStep | null;

/** One run's state machine. */
class Run {
  rec: RunRecord;
  #d: OrchestratorDeps;
  #m: UpdatesMachine | null;
  #cancel = new AbortController();
  #stepStart = 0;
  /** The outcome so far (install-failed / reboot-pending carry through verify). */
  #outcome: RunOutcome = "succeeded";
  /** Own holds already lifted (or found gone / no longer this run's). */
  #released = new Set<string>();
  /** Whether the end-of-run release has run (the report, or the last-resort one in `go`). */
  #releaseDone = false;

  constructor(d: OrchestratorDeps, m: UpdatesMachine | null, rec: RunRecord) {
    this.#d = d;
    this.#m = m;
    this.rec = rec;
    if (rec.installOk === false) this.#outcome = "install-failed";
  }

  requestCancel(): void {
    this.#cancel.abort();
  }

  get #cancelled(): boolean {
    return this.#cancel.signal.aborted;
  }

  get #now(): number {
    return this.#d.clock.now();
  }

  get #machine(): UpdatesMachine {
    if (!this.#m) throw new Error("machine not configured");
    return this.#m;
  }

  // ---- bookkeeping ----

  async #enter(step: RunStep, patch: Partial<RunRecord> = {}): Promise<void> {
    this.#stepStart = this.#now;
    this.rec = { ...this.rec, ...patch, step, stepAt: this.#stepStart };
    await this.#d.store.saveRun(this.rec);
  }

  async #log(
    ok: boolean,
    detail: string,
    extra: { code?: number; tail?: string } = {},
  ): Promise<void> {
    const entry: StepLog = {
      step: this.rec.step,
      startedAt: this.#stepStart,
      endedAt: this.#now,
      ok,
      detail: clampText(detail, MAX_REASON_LEN),
      ...(extra.code !== undefined ? { code: extra.code } : {}),
      ...(extra.tail ? { tail: clampTail(redactText(extra.tail)) } : {}),
    };
    this.rec = { ...this.rec, steps: [...this.rec.steps, entry] };
    await this.#d.store.saveRun(this.rec);
    this.#d.events({ kind: "step", run: this.rec, step: this.rec.step, text: entry.detail });
  }

  #alert(text: string): void {
    this.#d.events({ kind: "alert", run: this.rec, text: clampText(text, MAX_REASON_LEN) });
  }

  async #save(patch: Partial<RunRecord>): Promise<void> {
    this.rec = { ...this.rec, ...patch };
    await this.#d.store.saveRun(this.rec);
  }

  #verb(verb: RemoteVerb, m: UpdatesMachine = this.#machine): Promise<RemoteResult> {
    return this.#d.remote.run(m, verb, { timeoutMs: VERB_TIMEOUT_MS });
  }

  /** Sleep one poll, but no further than `until`; a cancel wakes it early. */
  #poll(until: number, signal?: AbortSignal): Promise<void> {
    const ms = Math.max(0, Math.min(POLL_MS, until - this.#now));
    return this.#d.clock.sleep(ms, signal);
  }

  #ownHolds(): RunHold[] {
    return this.rec.holds.filter((h) => !h.pausedBefore);
  }

  /**
   * Release this run's own holds: each pool whose pause is still this run's hold is resumed; one
   * whose pause is gone, expired or now someone else's is left as it is. The pools that couldn't
   * be resumed (each alerted with the exact command).
   */
  async #releaseOwn(): Promise<string[]> {
    const failed: string[] = [];
    const mine = holdReason(this.rec.id);
    for (const h of this.#ownHolds()) {
      if (this.#released.has(h.pool)) continue;
      const built = this.#d.paths ? resumeHoldCommand(h.pool, this.#d.paths) : null;
      const cmd = built?.ok
        ? `${built.command.program} ${built.command.args.join(" ")}`
        : `pause-pool.sh --resume ${h.pool}`;
      const s = await this.#d.pools.state(h.pool).catch(() => null);
      if (!s) {
        failed.push(h.pool);
        this.#alert(`Couldn't read pool ${h.pool}'s pause to release it; run: ${cmd}`);
        continue;
      }
      if (!s.pause || s.pause.reason !== mine) {
        // Already lifted, expired, or replaced by someone else's pause: not this run's to lift.
        this.#released.add(h.pool);
        continue;
      }
      const r = built?.ok
        ? await this.#d.pools.run(built.command).catch(() => ({ code: -1, output: "" }))
        : { code: -1, output: "" };
      if (r.code === 0) this.#released.add(h.pool);
      else {
        failed.push(h.pool);
        this.#alert(`Couldn't resume pool ${h.pool}; run: ${cmd}`);
      }
    }
    return failed;
  }

  // ---- the loop ----

  async go(from: RunStep | "restart-early"): Promise<RunRecord> {
    let next: Next;
    try {
      next = from === "restart-early" ? await this.#restartEarly() : from;
      while (next) next = await this.#step(next);
    } catch (err) {
      // A port threw: nothing more is attempted on the host; the holds are released all the same.
      const msg = err instanceof Error ? err.message : String(err);
      this.#alert(`The update stopped: ${msg}`);
      this.#outcome = CANCELLABLE_STEPS.includes(this.rec.step) ? "aborted" : "verify-failed";
      await this.#report().catch(() => {});
    } finally {
      // The report releases first; should it never have got that far, release here.
      if (!this.#releaseDone) {
        this.#releaseDone = true;
        await this.#releaseOwn().catch(() => {});
      }
    }
    return this.rec;
  }

  #step(step: RunStep): Promise<Next> {
    switch (step) {
      case "preflight":
        return this.#preflight();
      case "hold":
        return this.#hold();
      case "drain":
        return this.#drain();
      case "final-check":
        return this.#finalCheck();
      case "install":
        return this.#install();
      case "reboot":
        return this.#reboot();
      case "wait-boot":
        return this.#waitBoot();
      case "verify":
        return this.#verify();
      case "resume":
        return this.#resume();
      case "report":
        return this.#report().then(() => null);
    }
  }

  /** End before the install with `outcome`: the report releases this run's holds. */
  async #endEarly(outcome: RunOutcome, detail: string): Promise<Next> {
    await this.#log(outcome === "nothing-to-do", detail);
    this.#outcome = outcome;
    return "report";
  }

  async #restartEarly(): Promise<Next> {
    await this.#log(false, "Fleet restarted before the install; nothing was installed");
    this.#outcome = "aborted";
    return "report";
  }

  async #preflight(): Promise<Next> {
    await this.#enter("preflight");
    const m = this.#machine;
    const st = await this.#d.status.refresh(m);
    if (st.error || !st.host) {
      return this.#endEarly("aborted", `status check failed: ${st.error ?? "no status"}`);
    }
    const h = st.host;
    const due = this.rec.action === "restart" ? h.reboot.required : h.reboot.required ||
      this.rec.reboot === "always" ||
      (this.rec.mode === "all" ? h.pending.total > 0 : h.pending.security > 0);
    if (!due) return this.#endEarly("nothing-to-do", "nothing pending and no reboot due");
    const boot = await this.#verb("boot-id");
    const bootId = boot.code === 0 ? parseBootId(boot.stdout) : null;
    if (!bootId) {
      return this.#endEarly(
        "aborted",
        boot.unreachable ? "ssh didn't connect (or the host key didn't match)" : "no boot id",
      );
    }
    const v = await this.#verb("verify");
    const baseline = v.code === 0 ? parseVerifyDoc(v.stdout) : null;
    if (!baseline) return this.#endEarly("aborted", "no baseline from the host's verify");
    if (baseline.freeDiskMb !== null && baseline.freeDiskMb < this.#d.config.minFreeDiskMb) {
      return this.#endEarly(
        "aborted",
        `only ${baseline.freeDiskMb} MB free (needs ${this.#d.config.minFreeDiskMb})`,
      );
    }
    await this.#save({ bootId, baseline });
    if (this.#cancelled) return this.#endEarly("cancelled", "cancelled");
    await this.#log(
      true,
      `${h.pending.total} pending (${h.pending.security} security)${
        h.reboot.required ? ", reboot required" : ""
      }`,
    );
    const work = this.rec.action === "restart" ? "final-check" : "install";
    return m.pools.length > 0 ? "hold" : m.busy.length > 0 ? "drain" : work;
  }

  /** The drain's end: the drain cap from the run's start, or the window's end when sooner. */
  #drainDeadline(): number {
    return Math.min(
      this.rec.startedAt + this.rec.drainCapMinutes * MIN,
      this.rec.windowEnd ?? Infinity,
    );
  }

  /**
   * Poll the busy plugins (`only`: just these) every POLL_MS until they all say free or
   * `deadline`: `null` when free, else the last reason; `"cancelled"` on a cancel.
   */
  async #waitFree(
    deadline: number,
    only?: readonly BusyPluginName[],
  ): Promise<string | null | "cancelled"> {
    for (;;) {
      if (this.#cancelled) return "cancelled";
      const reason = await this.#busyNow(only);
      if (reason === null) return null;
      if (this.#now >= deadline) return reason;
      await this.#poll(deadline, this.#cancel.signal);
    }
  }

  async #hold(): Promise<Next> {
    await this.#enter("hold");
    const m = this.#machine;
    const deadline = this.#drainDeadline();
    // Work the pools don't do (a host's busy.d, a guest's jobs) is waited for before any hold:
    // holding the pools meanwhile would only keep CI jobs waiting on it.
    if (m.busy.some((b) => UNHELD_BUSY_PLUGINS.includes(b))) {
      const pre = await this.#waitFree(deadline, UNHELD_BUSY_PLUGINS);
      if (pre === "cancelled") return this.#endEarly("cancelled", "cancelled");
      if (pre !== null) {
        return this.#endEarly(
          "deferred-busy",
          `still busy at the drain cap (no pool held): ${pre}`,
        );
      }
    }
    const seconds = holdSeconds(this.rec, m, this.#now, deadline);
    const holdEnd = this.#now + seconds * 1000;
    for (const pool of m.pools) {
      const s = await this.#d.pools.state(pool);
      const covers = s.pause && (s.pause.until === null || s.pause.until >= holdEnd);
      if (s.pause && covers) {
        await this.#save({
          holds: [...this.rec.holds, { pool, until: s.pause.until, pausedBefore: true }],
        });
        continue;
      }
      const built = holdPoolCommand(pool, seconds, this.rec.id, this.#d.paths!);
      const r = built.ok
        ? await this.#d.pools.run(built.command)
        : { code: -1, output: built.message };
      if (r.code !== 0) {
        return this.#endEarly("aborted", `couldn't hold ${pool}`);
      }
      // A pool paused before (but not long enough) is held too, and still never resumed.
      await this.#save({
        holds: [...this.rec.holds, { pool, until: holdEnd, pausedBefore: s.pause !== null }],
      });
    }
    if (this.#cancelled) return this.#endEarly("cancelled", "cancelled");
    const before = this.rec.holds.filter((x) => x.pausedBefore).map((x) => x.pool);
    await this.#log(
      true,
      `held ${m.pools.join(", ")} for ${Math.round(seconds / 60)} min${
        before.length ? ` (already paused: ${before.join(", ")})` : ""
      }`,
    );
    return "drain";
  }

  #busyNow(only?: readonly BusyPluginName[]): Promise<string | null> {
    const m = this.#machine;
    return checkBusy({
      machine: only ? { ...m, busy: m.busy.filter((b) => only.includes(b)) } : m,
      config: this.#d.config,
      pools: this.#d.pools,
      remote: this.#d.remote,
      telemetry: this.#d.telemetry,
      activeRun: this.rec,
    }).then(busyReason);
  }

  async #drain(): Promise<Next> {
    await this.#enter("drain");
    const r = await this.#waitFree(this.#drainDeadline());
    if (r === "cancelled") return this.#endEarly("cancelled", "cancelled while draining");
    if (r !== null) return this.#endEarly("deferred-busy", `still busy at the drain cap: ${r}`);
    await this.#log(true, "idle");
    return "final-check";
  }

  /** Step 3's checks (the pause must still cover `needed` ms); the reason they fail, or `null`. */
  async #stillClear(needed: number): Promise<string | null> {
    const busy = await this.#busyNow();
    if (busy) return busy;
    for (const h of this.rec.holds) {
      const s = await this.#d.pools.state(h.pool);
      if (!s.pause) return `${h.pool} is no longer paused`;
      if (s.pause.until !== null && s.pause.until - this.#now < needed) {
        return `${h.pool}'s pause ends too soon`;
      }
    }
    return null;
  }

  /**
   * The failed units again, just before the install: a unit that fails during the drain (a timer's
   * run of a service that fails every day) is not the update's doing. Joined to the preflight's.
   */
  async #refreshFailedUnits(): Promise<void> {
    const v = await this.#verb("verify").catch(() => null);
    // The units are read whatever the exit code: a failing verify.d hook still lists them.
    const doc = v ? parseVerifyDoc(v.stdout) : null;
    if (!doc) return;
    const base = this.rec.baseline;
    await this.#save({
      baseline: base
        ? { ...base, failedUnits: mergeFailedUnits(base.failedUnits, doc.failedUnits) }
        : doc,
    });
  }

  async #finalCheck(): Promise<Next> {
    await this.#enter("final-check");
    const reason = await this.#stillClear(workBudgetMs(this.rec, this.#machine, "final-check"));
    if (reason) return this.#endEarly("aborted", `final check: ${reason}`);
    if (this.#cancelled) return this.#endEarly("cancelled", "cancelled");
    await this.#refreshFailedUnits();
    await this.#log(true, "clear");
    if (this.rec.action === "restart") {
      // Restart only: nothing installs; the restart preflight found required is the reason.
      await this.#save({ rebootNeeded: true });
      return "reboot";
    }
    return "install";
  }

  async #install(): Promise<Next> {
    const resuming = this.rec.step === "install" && this.rec.installAt !== null;
    if (!resuming) {
      // From here on a cancel is refused (#enter moves the step past the cancellable ones).
      // One write: a restart sees the step and when the install was asked for together.
      await this.#enter("install", { installAt: this.#now });
      const verb = this.rec.mode === "all" ? "install-all" : "install-security";
      const kick = await this.#verb(verb);
      if (!kick.unreachable && !kick.timedOut && kick.code !== 0) {
        await this.#save({ installOk: false });
        await this.#log(false, `the host refused the install (exit ${kick.code})`, {
          code: kick.code,
          tail: kick.stdout,
        });
        this.#outcome = "install-failed";
        return "verify";
      }
    } else {
      this.#stepStart = this.rec.stepAt;
    }
    const installAt = this.rec.installAt!;
    const end = installAt + INSTALL_CAP_MS;
    for (;;) {
      const r = await this.#verb("result");
      const doc = r.code === 0 ? parseResultDoc(r.stdout) : null;
      const ours = doc && doc.startedAt !== null && doc.startedAt >= installAt - RESULT_SKEW_MS;
      if (doc && ours && (doc.state === "succeeded" || doc.state === "failed")) {
        const ok = doc.state === "succeeded";
        await this.#save({ installOk: ok, rebootNeeded: doc.rebootRequired });
        await this.#log(ok, ok ? "installed" : "the install failed", {
          ...(doc.exitCode !== null ? { code: doc.exitCode } : {}),
          tail: doc.tail,
        });
        if (!ok) {
          this.#outcome = "install-failed";
          return "verify";
        }
        return "reboot";
      }
      if (this.#now >= end) {
        await this.#save({ installOk: false });
        await this.#log(false, "the install didn't finish within 60 min");
        this.#outcome = "install-failed";
        return "verify";
      }
      await this.#poll(end);
    }
  }

  async #reboot(): Promise<Next> {
    const resumingSent = this.rec.step === "reboot" && this.rec.rebooted;
    if (resumingSent) return "wait-boot";
    await this.#enter("reboot");
    const policy = this.rec.reboot;
    const want = policy === "always" || (policy === "if-needed" && this.rec.rebootNeeded);
    if (!want) {
      if (this.rec.rebootNeeded) {
        this.#outcome = "reboot-pending";
        await this.#log(false, "a reboot is required; the policy is never");
      } else await this.#log(true, "no reboot needed");
      return "verify";
    }
    const reason = await this.#stillClear(workBudgetMs(this.rec, this.#machine, "reboot"));
    if (reason) {
      this.#outcome = "reboot-pending";
      await this.#log(false, `reboot skipped: ${reason}`);
      return "verify";
    }
    // Recorded before it is sent: a restart never sends a second reboot.
    await this.#save({ rebooted: true });
    const r = await this.#verb("reboot");
    if (!r.unreachable && r.code !== 0) {
      await this.#save({ rebooted: false });
      this.#outcome = "reboot-pending";
      await this.#log(false, `the host refused the reboot (exit ${r.code})`, { code: r.code });
      return "verify";
    }
    await this.#log(true, "reboot asked");
    return "wait-boot";
  }

  async #waitBoot(): Promise<Next> {
    if (this.rec.step !== "wait-boot") await this.#enter("wait-boot");
    else this.#stepStart = this.rec.stepAt;
    const end = this.#stepStart + bootWaitMs(this.#machine);
    for (;;) {
      const r = await this.#verb("boot-id");
      const id = r.code === 0 ? parseBootId(r.stdout) : null;
      if (id && id !== this.rec.bootId) {
        await this.#log(true, "back up");
        return "verify";
      }
      if (this.#now >= end) {
        await this.#log(false, "the host didn't come back");
        this.#alert(
          `${this.#machine.id} didn't come back after the reboot${
            this.#ownHolds().length ? "; its pools are resumed" : ""
          }.`,
        );
        this.#outcome = "host-down";
        return this.#machine.pools.length > 0 ? "resume" : "report";
      }
      await this.#poll(end);
    }
  }

  /** Why the host fails verify, or `[]`. */
  async #verifyProblems(): Promise<string[]> {
    const m = this.#machine;
    const r = await this.#verb("verify");
    const v = r.code === 0 ? parseVerifyDoc(r.stdout) : null;
    if (!v) return [r.unreachable ? "the host didn't answer verify" : "no verify document"];
    const base: VerifyDoc | null = this.rec.baseline;
    const out: string[] = [];
    if (v.system && v.system !== "running" && v.system !== "degraded") {
      out.push(`system is ${v.system}`);
    }
    const fresh = newFailedUnits(base?.failedUnits ?? [], v.failedUnits);
    if (fresh.length) out.push(`new failed units: ${fresh.join(", ")}`);
    if (base?.docker === "active" && v.docker !== "active") out.push("docker isn't active");
    for (const mount of m.verify.mounts) {
      if (!v.mounts.includes(mount)) out.push(`${mount} isn't mounted`);
    }
    for (const c of v.checks) if (!c.ok) out.push(`verify.d/${c.name} failed`);
    const ios = (l: readonly string[] | null) => (l ?? []).some((p) => /\biOS\b/.test(p));
    if (m.os === "macos" && ios(base?.xcodePlatforms ?? null) && !ios(v.xcodePlatforms)) {
      out.push(
        "the Xcode iOS platform is gone (repair: xcodebuild -downloadPlatform iOS, as the login user)",
      );
    }
    for (const g of m.verify.reach) {
      const guest = this.#d.config.machines.find((x) => x.id === g);
      if (!guest) continue;
      const gr = await this.#verb("boot-id", guest);
      if (gr.code !== 0 || !parseBootId(gr.stdout)) out.push(`${g} doesn't answer`);
    }
    if (m.pools.length > 0) {
      const ready = await this.#d.pools.ready(m.pools);
      if (!ready.ok) out.push(`slots not ready: ${ready.reason}`);
    }
    return out;
  }

  async #verify(): Promise<Next> {
    if (this.rec.step !== "verify") await this.#enter("verify");
    else this.#stepStart = this.rec.stepAt;
    const problems = await this.#verifyProblems();
    if (problems.length) {
      await this.#log(false, problems.join("; "));
      // Reported, not held: the pools go back to work and the alert asks for a look.
      this.#alert(
        `${this.#machine.id} failed verify after its update: ${problems.join("; ")}${
          this.#ownHolds().length ? " (its pools are resumed)" : ""
        }`,
      );
      this.#outcome = "verify-failed";
    } else await this.#log(true, "verified");
    return this.#machine.pools.length > 0 ? "resume" : "report";
  }

  async #resume(): Promise<Next> {
    await this.#enter("resume");
    const failed = await this.#releaseOwn();
    if (failed.length) {
      await this.#log(false, `couldn't resume ${failed.join(", ")}`);
      if (this.#outcome === "succeeded") this.#outcome = "resume-failed";
    } else {
      const own = this.#ownHolds().map((h) => h.pool);
      await this.#log(true, own.length ? `resumed ${own.join(", ")}` : "nothing to resume");
    }
    return "report";
  }

  async #report(): Promise<void> {
    // First, whatever happened: this run's holds are released (a no-op after the resume step).
    this.#releaseDone = true;
    const kept = await this.#releaseOwn().catch(() => this.#ownHolds().map((h) => h.pool));
    if (kept.length) this.#alert(`Pools left paused: ${kept.join(", ")}`);
    await this.#enter("report", { keptHolds: kept });
    const outcome = this.#outcome;
    this.rec = { ...this.rec, outcome };
    const entry: AuditEntry = {
      v: 1,
      id: this.rec.id,
      machine: this.rec.machine,
      origin: this.rec.origin,
      ...(this.rec.action ? { action: this.rec.action } : {}),
      mode: this.rec.mode,
      reboot: this.rec.reboot,
      startedAt: this.rec.startedAt,
      endedAt: this.#now,
      outcome,
      steps: this.rec.steps,
      keptHolds: this.rec.keptHolds,
    };
    await this.#d.store.appendAudit(entry);
    this.#d.events({ kind: "done", run: this.rec, outcome });
    if (this.#m) await this.#d.status.refresh(this.#m).catch(() => null);
    await this.#d.store.clearRun(this.rec.id);
  }
}
