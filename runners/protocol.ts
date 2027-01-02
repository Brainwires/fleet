// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet M4 runner backend contract and authenticated launcher protocol parser.
//
// Every runner backend (`command`, `docker`, and future M5 backends) implements `RunnerBackend`
// and speaks the single-use sandbox protocol:
//   boot -> READY -> configure(jitConfig on stdin) -> listening -> running -> done (CLEAN|NOT CLEAN)
//
// Security invariant: the JIT runner config is handed ONLY to `configure()` and delivered over
// stdin/pipe; it is never placed in argv, environment logs, or error messages. Critical markers
// (`VERDICT: NOT CLEAN`, `RUNNER_OUTDATED`) are authenticated with a per-launch nonce so untrusted
// job output cannot spoof a pool pause.

/** Explicit lifecycle phase of a single-use runner sandbox. */
export type SandboxPhase =
  | "booting"
  | "ready"
  | "listening"
  | "running"
  | "done";

/** Valid forward transitions of {@linkcode SandboxPhase}. */
export const SANDBOX_TRANSITIONS: Readonly<Record<SandboxPhase, readonly SandboxPhase[]>> = {
  booting: ["ready", "done"],
  ready: ["listening", "running", "done"],
  listening: ["running", "done"],
  running: ["done"],
  done: [],
};

/** Exit code indicating GitHub rejected the runner version as outdated/deprecated. */
export const RUNNER_OUTDATED_RC = 7;

/** Exit code indicating the listener timed out waiting for a job. */
export const RUNNER_IDLE_RC = 10;

/** Exit codes indicating a sandbox preflight or scrub failure (fail-closed -> pool pause). */
export const NOT_CLEAN_RCS: readonly number[] = [5, 6, 11];

/** Outcome captured when a sandbox reaches `phase === "done"`. */
export interface SandboxResult {
  readonly rc: number;
  readonly clean: boolean;
  readonly runnerOutdated: boolean;
  readonly idle: boolean;
  readonly diskBeforeGb: number | null;
  readonly diskAfterGb: number | null;
  readonly reason?: string;
}

/** Snapshot of a sandbox's current state. */
export interface SandboxState {
  readonly phase: SandboxPhase;
  readonly configured: boolean;
  readonly startedAtMs: number;
  readonly jobName: string | null;
  readonly result: SandboxResult | null;
}

/** Inputs required to boot one single-use sandbox for a pool slot. */
export interface BootSpec {
  readonly pool: string;
  readonly slot: number;
  /** Optional serialized JSON policy file content delivered read-only into the sandbox. */
  readonly policyJson?: string;
  /** Optional per-launch extra non-secret environment variables. */
  readonly env?: Readonly<Record<string, string>>;
  /** Optional hard wall-clock timeout in milliseconds (default 6 h). */
  readonly maxRuntimeMs?: number;
}

/** One preflight diagnostic check emitted by `backend.doctor()`. */
export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** Aggregated preflight report for a runner backend. */
export interface DoctorReport {
  readonly backend: string;
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
}

/** Summary of a sandbox currently running on this host (for telemetry / Machines API). */
export interface RunningSandboxSummary {
  readonly id: string;
  readonly pool: string;
  readonly slot: number;
  readonly backend: string;
  readonly status: string;
}

/** Result of scrubbing a slot's leftover sandboxes / volumes. */
export interface ScrubReport {
  readonly pool: string;
  readonly slot: number;
  readonly clean: boolean;
  readonly removed: readonly string[];
  readonly detail: string;
}

/** Handle to one booted single-use sandbox. */
export interface RunnerSandbox {
  readonly id: string;
  readonly pool: string;
  readonly slot: number;
  readonly nonce: string;
  state(): SandboxState;
  /** Deliver the single-use JIT runner config via stdin. Must be called at most once when READY. */
  configure(jitConfig: string): Promise<void>;
  /** Abort a sandbox that has not yet been configured (writes `ABORT` on stdin). */
  abort(): Promise<void>;
  /** Resolve once the sandbox finishes teardown and produces its final {@linkcode SandboxResult}. */
  wait(): Promise<SandboxResult>;
  /** Force-stop and release any remaining local handles. */
  dispose(): Promise<void>;
}

/** Frozen M4 contract implemented by every Fleet runner backend. */
export interface RunnerBackend {
  readonly kind: "command" | "docker";
  doctor(): Promise<DoctorReport>;
  boot(spec: BootSpec): Promise<RunnerSandbox>;
  scrub(pool: string, slot: number): Promise<ScrubReport>;
  list(): Promise<readonly RunningSandboxSummary[]>;
}

/** Generate a 128-bit random hex nonce for authenticating launcher markers. */
export function generateLaunchNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Validate a pool name (`[a-z0-9][a-z0-9_-]{0,63}`). */
export function validatePoolName(pool: string): string {
  const trimmed = pool.trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(trimmed)) {
    throw new Error(`Invalid pool name "${pool}"`);
  }
  return trimmed;
}

/** Validate a slot number (positive integer `1..64`). */
export function validateSlotNumber(slot: number): number {
  if (!Number.isInteger(slot) || slot < 1 || slot > 64) {
    throw new Error(`Invalid slot number ${slot} (expected integer 1..64)`);
  }
  return slot;
}

const LOG_PREFIX = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [A-Za-z0-9._-]+: /;

/**
 * Stateful, nonce-authenticated line parser for the Fleet / Denext runner launcher protocol.
 *
 * Accepts both `FLEET_MARK <nonce> <marker>` and legacy `DENEXT_MARK <nonce> <marker>` lines.
 * Once any authenticated nonce marker is observed, unauthenticated markers in subsequent lines
 * are ignored so untrusted job stdout cannot forge `VERDICT: NOT CLEAN` or `RUNNER_OUTDATED`.
 */
export class ProtocolParser {
  #phase: SandboxPhase = "booting";
  #configured = false;
  #jobName: string | null = null;
  #marked = false;
  #done = false;
  #rc: number | undefined;
  #clean: boolean | undefined;
  #runnerOutdated = false;
  #idle = false;
  #diskBeforeGb: number | null = null;
  #diskAfterGb: number | null = null;
  #reason: string | undefined;

  readonly #startedAtMs: number;
  readonly #nonce: string;
  readonly #markPrefixes: readonly string[];
  readonly #exitPrefixes: readonly string[];

  constructor(nonce: string, startedAtMs = Date.now()) {
    if (!/^[a-f0-9]{16,64}$/i.test(nonce)) {
      throw new Error("ProtocolParser requires a hex nonce (16..64 chars)");
    }
    this.#nonce = nonce;
    this.#startedAtMs = startedAtMs;
    this.#markPrefixes = [`FLEET_MARK ${nonce} `, `DENEXT_MARK ${nonce} `];
    this.#exitPrefixes = [`FLEET_LAUNCHER_EXIT ${nonce} rc=`, `DENEXT_LAUNCHER_EXIT ${nonce} rc=`];
  }

  get nonce(): string {
    return this.#nonce;
  }

  /** Record that the single-use JIT config was handed to the sandbox. */
  markConfigured(): void {
    this.#configured = true;
  }

  /** Feed one output line from the launcher's stdout/stderr stream. */
  feedLine(rawLine: string): void {
    if (this.#done) return;
    const line = rawLine.replace(/\r$/, "");

    for (const prefix of this.#exitPrefixes) {
      if (line.startsWith(prefix)) {
        const rc = Number.parseInt(line.slice(prefix.length).trim(), 10);
        this.markExited(Number.isFinite(rc) ? rc : 1);
        return;
      }
    }

    for (const prefix of this.#markPrefixes) {
      if (line.startsWith(prefix)) {
        this.#marked = true;
        this.#handleMarker(line.slice(prefix.length), true);
        return;
      }
    }

    if (!this.#marked) {
      this.#handleMarker(line, false);
    }

    if (this.#configured) {
      const runningMatch = /Running job:\s*(.+)$/.exec(line);
      if (runningMatch) {
        this.#jobName = runningMatch[1].trim().slice(0, 200);
        this.#transition("running");
      } else if (line.includes("Listening for Jobs") && this.#phase !== "running") {
        this.#transition("listening");
      }
    }
  }

  /** Finalize the parser when the underlying launcher process exits with `exitCode`. */
  markExited(exitCode: number, reason?: string): void {
    if (this.#done) return;
    this.#rc ??= exitCode;
    if (exitCode === RUNNER_OUTDATED_RC || this.#rc === RUNNER_OUTDATED_RC) {
      this.#runnerOutdated = true;
    }
    if (exitCode === RUNNER_IDLE_RC || this.#rc === RUNNER_IDLE_RC) {
      this.#idle = true;
    }
    if (NOT_CLEAN_RCS.includes(exitCode) || NOT_CLEAN_RCS.includes(this.#rc)) {
      this.#clean = false;
    }
    if (reason) this.#reason = reason;
    this.#done = true;
    this.#transition("done");
  }

  /** Current immutable state snapshot. */
  snapshot(): SandboxState {
    return {
      phase: this.#phase,
      configured: this.#configured,
      startedAtMs: this.#startedAtMs,
      jobName: this.#jobName,
      result: this.#done ? this.#buildResult() : null,
    };
  }

  #buildResult(): SandboxResult {
    return {
      rc: this.#rc ?? 1,
      clean: this.#clean === true,
      runnerOutdated: this.#runnerOutdated,
      idle: this.#idle,
      diskBeforeGb: this.#diskBeforeGb,
      diskAfterGb: this.#diskAfterGb,
      ...(this.#reason ? { reason: this.#reason } : {}),
    };
  }

  #transition(next: SandboxPhase): void {
    if (this.#phase === next) return;
    if (SANDBOX_TRANSITIONS[this.#phase].includes(next)) {
      this.#phase = next;
    }
  }

  #handleMarker(marker: string, authentic: boolean): void {
    if (marker === "FLEET_RUNNER_READY" || marker === "DENEXT_RUNNER_READY") {
      if (this.#phase === "booting") this.#transition("ready");
      return;
    }
    if (marker.startsWith("FLEET_DISK_BEFORE_GB=") || marker.startsWith("DENEXT_DISK_BEFORE_GB=")) {
      const n = Number(marker.split("=")[1]);
      if (Number.isFinite(n)) this.#diskBeforeGb = n;
      return;
    }
    if (marker.startsWith("FLEET_DISK_AFTER_GB=") || marker.startsWith("DENEXT_DISK_AFTER_GB=")) {
      const n = Number(marker.split("=")[1]);
      if (Number.isFinite(n)) this.#diskAfterGb = n;
      return;
    }
    if (marker.startsWith("FLEET_RUNNER_OUTDATED") || marker.startsWith("DENEXT_RUNNER_OUTDATED")) {
      // Only believe outdated markers when nonce-authenticated (otherwise exit code 7 decides).
      if (authentic) this.#runnerOutdated = true;
      return;
    }
    if (marker.startsWith("FLEET_RUNNER_IDLE") || marker.startsWith("DENEXT_RUNNER_IDLE")) {
      this.#idle = true;
      return;
    }
    if (
      marker.startsWith("FLEET_RUNNER_RESULT rc=") || marker.startsWith("DENEXT_RUNNER_RESULT rc=")
    ) {
      const eq = marker.indexOf("rc=");
      const rc = Number.parseInt(marker.slice(eq + 3).trim(), 10);
      if (Number.isFinite(rc)) this.#rc = rc;
      return;
    }
    const stripped = authentic ? marker : marker.replace(LOG_PREFIX, "");
    if (stripped.startsWith("VERDICT: NOT CLEAN")) {
      this.#clean = false;
    } else if (stripped.startsWith("VERDICT: CLEAN")) {
      // NOT CLEAN is sticky — never overwrite a prior false verdict.
      this.#clean ??= true;
    }
  }
}
