// Controls, with their guardrails as hard rules (pure, unit-tested). Every control is checked here
// first; the backend then asks for confirmation in a native dialog naming exactly what will happen,
// and only then calls GitHub (or, with the runner scheduler integration, its scripts) and logs the
// action to the event log as the user's.
//
// - Cancel on a protected branch (settings `branches.rules`: by default each repo's own default
//   branch) warns or is refused, per the rule. By provenance, not name: a fork PR's (or any PR's)
//   branch named `main` is not the repo's `main`, so cancelling it is a plain cancel.
// - Every dialog names the full owner/repo, who started the run and whether it is a fork PR; run,
//   job and branch names are quoted, stripped of control characters and capped (they are text
//   anyone who can open a PR chooses).
// - Controls act on the watched repos only (the configured owners', past the allow / deny lists).
// - Re-run on a release branch (rel/*) warns that a failed attempt on a release commit blocks its
//   tag, so the fix is a new commit.
// - Dispatch when the workflow already has a live run on the same commit SHA warns or is refused,
//   per the protecting rule (else `branches.otherDuplicateDispatch`); a cancelled one only warns.
// - Pool commands run only exact absolute paths with argv built here (no shell, no free text but a
//   sanitized reason), for known pools only; nothing restarts a VM or deletes anything. With the
//   runners API (settings `integrations.runners`) the same checks build its request instead.
// - Host drain / resume take a host id (no leading `-`, so it can't read as a flag) and a sanitized
//   reason; the scheduler refuses an unknown host (exit 2 / `404 not_found`).

import { PR_EVENTS } from "./classify.ts";
import { resolvePoolId } from "./pools.ts";
import { duplicateDispatchPolicy, protectingRule } from "./branches.ts";
import { type BranchRule, expandHome, repoWatched, type SchedulerControls } from "./settings.ts";
import { ACTOR_RE, API_PREFIX, exitCodeFor, type RunnersClient } from "./runners-api.ts";

/** A GitHub control. */
export type GitHubControl =
  | { kind: "cancel-run"; repo: string; runId: number }
  | { kind: "rerun-failed"; repo: string; runId: number }
  | { kind: "rerun-all"; repo: string; runId: number }
  | { kind: "rerun-job"; repo: string; runId: number; jobId: number }
  | {
    kind: "dispatch";
    repo: string;
    workflowId: number;
    ref: string;
    inputs: Record<string, string>;
  };

/** What a run looks like to the guardrails. */
export interface RunFacts {
  readonly id: number;
  readonly workflow: string;
  readonly branch: string;
  readonly sha: string;
  readonly jobs: number;
  /** The repo's own default branch, when known. */
  readonly repoDefaultBranch?: string | null;
  readonly jobName?: string;
  /** The run's event (`push`, `pull_request`, …), when known. */
  readonly event?: string;
  /** Who started the run (this attempt), when known. */
  readonly actor?: string | null;
  /** A fork PR (the head commit from another repo). */
  readonly fork?: boolean;
  /** The fork's owner, when it is one. */
  readonly forkOwner?: string | null;
}

/** What a dispatch looks like to the guardrails. */
export interface DispatchFacts {
  readonly workflow: string;
  readonly ref: string;
  /** The SHA the ref points at. */
  readonly sha: string;
  /** Runs of this workflow on that SHA (any status). */
  readonly sameShaRuns: readonly { id: number; status: string; conclusion: string | null }[];
  readonly repoDefaultBranch?: string | null;
}

/** The verdict: either refused (with a required refusal reason, no dialog) or allowed. */
export type ControlCheck =
  | {
    readonly allowed: false;
    readonly refusal: string;
    /** The dialog's main line: exactly what will happen. */
    readonly message: string;
    /** Who and where from (owner/repo, actor, fork status): the dialog's first detail line. */
    readonly facts?: string;
    /** Warnings shown under it. */
    readonly warnings: readonly string[];
    /** The confirm button's label. */
    readonly confirmLabel: string;
  }
  | {
    readonly allowed: true;
    readonly refusal?: undefined;
    /** The dialog's main line: exactly what will happen. */
    readonly message: string;
    /** Who and where from (owner/repo, actor, fork status): the dialog's first detail line. */
    readonly facts?: string;
    /** Warnings shown under it. */
    readonly warnings: readonly string[];
    /** The confirm button's label. */
    readonly confirmLabel: string;
  };

const RELEASE = /^rel\//;

/** Whether a branch NAME of `repo` is protected (see protectedRunRule for a run). */
export function isProtectedBranch(
  repo: string,
  branch: string,
  repoDefault?: string | null,
): boolean {
  return protectingRule(repo, branch, repoDefault) !== undefined;
}

/**
 * The rule protecting a run's branch: a protected name, from the repo itself, not a PR event (a
 * fork PR from a branch named `main` is not on `main`); `undefined` when none.
 */
export function protectedRunRule(repo: string, run: RunFacts): BranchRule | undefined {
  if (run.fork === true || PR_EVENTS.has(run.event ?? "")) return undefined;
  return protectingRule(repo, run.branch, run.repoDefaultBranch);
}

/** Names in dialogs are at most this long. */
export const DIALOG_NAME_MAX = 80;

/**
 * Text someone else chose (a run, job or branch name), fit for a dialog: control characters,
 * newlines and bidi overrides become spaces, runs of space collapse, capped at `max` with "…".
 */
export function dialogText(text: string, max = DIALOG_NAME_MAX): string {
  const t = text
    .replace(/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** A name, quoted (an embedded `"` can't close the quote early). */
export const quoted = (text: string) => `"${dialogText(text).replace(/"/g, "”")}"`;

const short = (repo: string) => repo.split("/")[1] ?? repo;
const jobsText = (n: number) => `${n} job${n === 1 ? "" : "s"}`;

/** The dialog's facts line: who started it, and from where. */
function factsOf(run: RunFacts): string {
  const actor = run.actor ? `Started by ${dialogText(run.actor, 40)}` : "Started by (not reported)";
  const origin = run.fork
    ? `fork PR from ${dialogText(run.forkOwner ?? "an unknown owner", 40)}`
    : run.event && PR_EVENTS.has(run.event)
    ? "a PR from a branch of this repo"
    : "from this repo";
  return `${actor} · ${origin}${run.event ? ` · ${dialogText(run.event, 40)}` : ""}`;
}
/** Check a run control (cancel / re-run). */
export function checkRunControl(
  c: Exclude<GitHubControl, { kind: "dispatch" }>,
  run: RunFacts,
): ControlCheck {
  const on = `in ${c.repo}: ${quoted(run.workflow)} on ${quoted(run.branch)}${
    run.fork ? ` (fork PR from ${dialogText(run.forkOwner ?? "an unknown owner", 40)})` : ""
  }`;
  const facts = factsOf(run);
  const warnings: string[] = [];
  if (c.kind !== "cancel-run" && RELEASE.test(run.branch)) {
    warnings.push(
      "This is a release branch: a failed attempt on a release commit blocks its tag, so the fix is a new commit, not a re-run.",
    );
  }
  switch (c.kind) {
    case "cancel-run": {
      const message = `Cancel run ${run.id} ${on}, ${jobsText(run.jobs)}?`;
      const rule = protectedRunRule(c.repo, run);
      if (rule?.cancel === "refuse") {
        return {
          allowed: false,
          refusal: `Cancel is refused on ${dialogText(run.branch)}: ${
            short(c.repo)
          }'s protected branch must stay green.`,
          message,
          facts,
          warnings,
          confirmLabel: "Cancel run",
        };
      }
      if (rule) {
        warnings.push(
          `${quoted(run.branch)} is a protected branch of ${
            short(c.repo)
          }: a cancelled run leaves it without a result until the next one.`,
        );
      }
      return { allowed: true, message, facts, warnings, confirmLabel: "Cancel run" };
    }
    case "rerun-failed":
      return {
        allowed: true,
        message: `Re-run the failed jobs of run ${run.id} ${on}?`,
        facts,
        warnings,
        confirmLabel: "Re-run failed jobs",
      };
    case "rerun-all":
      return {
        allowed: true,
        message: `Re-run all ${jobsText(run.jobs)} of run ${run.id} ${on}?`,
        facts,
        warnings,
        confirmLabel: "Re-run all",
      };
    case "rerun-job":
      return {
        allowed: true,
        message: `Re-run job ${quoted(run.jobName ?? String(c.jobId))} of run ${run.id} ${on}?`,
        facts,
        warnings,
        confirmLabel: "Re-run job",
      };
  }
}

/** Check a workflow dispatch. */
export function checkDispatch(
  c: Extract<GitHubControl, { kind: "dispatch" }>,
  d: DispatchFacts,
): ControlCheck {
  const inputs = Object.entries(c.inputs);
  const message = `Dispatch ${quoted(d.workflow)} in ${c.repo} on ${quoted(d.ref)} (${
    d.sha.slice(0, 7)
  })${inputs.length ? ` with ${inputs.map(([k, v]) => `${k}=${quoted(v)}`).join(", ")}` : ""}?`;
  const live = d.sameShaRuns.filter((r) => r.conclusion !== "cancelled");
  if (live.length > 0) {
    const policy = duplicateDispatchPolicy(c.repo, d.ref, d.repoDefaultBranch);
    if (policy === "refuse") {
      return {
        allowed: false,
        refusal: `This commit already has run ${
          live[0].id
        }; a second run on one SHA isn't allowed.`,
        message,
        warnings: [],
        confirmLabel: "Dispatch",
      };
    }
    const warnings = policy === "warn"
      ? [`This commit already has run ${live[0].id}; this starts a second run on the same SHA.`]
      : [];
    return { allowed: true, message, warnings, confirmLabel: "Dispatch" };
  }
  const warnings = d.sameShaRuns.length
    ? [`This commit had run ${d.sameShaRuns[0].id}, cancelled; a new run takes its place.`]
    : [];
  return { allowed: true, message, warnings, confirmLabel: "Dispatch" };
}

/** The GitHub request a control makes. */
export function controlRequest(c: GitHubControl): { path: string; body?: unknown } {
  const r = `/repos/${c.repo}/actions`;
  switch (c.kind) {
    case "cancel-run":
      return { path: `${r}/runs/${c.runId}/cancel` };
    case "rerun-failed":
      return { path: `${r}/runs/${c.runId}/rerun-failed-jobs` };
    case "rerun-all":
      return { path: `${r}/runs/${c.runId}/rerun` };
    case "rerun-job":
      return { path: `${r}/jobs/${c.jobId}/rerun` };
    case "dispatch":
      return {
        path: `${r}/workflows/${c.workflowId}/dispatches`,
        body: { ref: c.ref, inputs: c.inputs },
      };
  }
}

/**
 * A watched repo (a configured owner's, past the allow / deny lists), as a name GitHub would accept
 * (and nothing that could reach a path or shell). Controls never act outside them.
 */
export function validRepo(repo: unknown): repo is string {
  return typeof repo === "string" && repoWatched(repo);
}

/** A git ref for a dispatch: a branch or tag name, no spaces, no `..`, no leading `-`. */
export function validRef(ref: unknown): ref is string {
  return typeof ref === "string" && /^[\w./-]{1,200}$/.test(ref) && !ref.includes("..") &&
    !ref.startsWith("-") && !ref.endsWith("/") && !ref.endsWith(".lock");
}

// ---- workflow_dispatch inputs (only that block of the YAML is read) ----

/** One declared input. */
export interface DispatchInput {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly default: string;
  readonly type: "string" | "boolean" | "choice" | "number" | "environment";
  readonly options: readonly string[];
}

const unquote = (v: string) => {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t.replace(/\s+#.*$/, "");
};
const indentOf = (l: string) => l.length - l.trimStart().length;

/**
 * Whether a workflow declares `workflow_dispatch`, and its inputs, read from `on.workflow_dispatch`
 * only (a small indentation reader for that block; the rest of the file is ignored). `null` when
 * the workflow has no `workflow_dispatch` trigger.
 */
export function parseDispatchInputs(yaml: string): DispatchInput[] | null {
  const lines = yaml.replace(/\r/g, "").split("\n");
  // The `on:` key at the top level (or `"on":` / `true:` as some YAML writers emit it).
  const onIdx = lines.findIndex((l) => /^(on|"on"|'on'|true):/.test(l));
  if (onIdx === -1) return null;
  const onLine = lines[onIdx];
  const inline = onLine.slice(onLine.indexOf(":") + 1).trim();
  if (inline) {
    // `on: workflow_dispatch` or `on: [push, workflow_dispatch]`: no inputs.
    return /\bworkflow_dispatch\b/.test(inline) ? [] : null;
  }
  let wdIdx = -1;
  let wdIndent = 0;
  for (let i = onIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    if (indentOf(l) === 0) break;
    if (/^\s+workflow_dispatch:/.test(l)) {
      wdIdx = i;
      wdIndent = indentOf(l);
      break;
    }
  }
  if (wdIdx === -1) return null;
  // The block under workflow_dispatch.
  const block: string[] = [];
  for (let i = wdIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trimStart().startsWith("#")) continue;
    if (indentOf(l) <= wdIndent) break;
    block.push(l);
  }
  const inputsAt = block.findIndex((l) => /^\s+inputs:\s*$/.test(l));
  if (inputsAt === -1) return [];
  const inputsIndent = indentOf(block[inputsAt]);
  const out: DispatchInput[] = [];
  let cur: { name: string; fields: Record<string, string>; options: string[] } | null = null;
  let nameIndent = -1;
  let inOptions = false;
  const flush = () => {
    if (!cur) return;
    const f = cur.fields;
    const type =
      (["string", "boolean", "choice", "number", "environment"] as const).find((t) =>
        t === unquote(f.type ?? "string")
      ) ?? "string";
    out.push({
      name: cur.name,
      description: unquote(f.description ?? ""),
      required: unquote(f.required ?? "false") === "true",
      default: unquote(f.default ?? ""),
      type,
      options: cur.options,
    });
  };
  for (let i = inputsAt + 1; i < block.length; i++) {
    const l = block[i];
    const ind = indentOf(l);
    if (ind <= inputsIndent) break;
    const t = l.trim();
    if (nameIndent === -1) nameIndent = ind;
    if (ind === nameIndent) {
      flush();
      const m = t.match(/^([\w-]+):\s*$/);
      cur = m ? { name: m[1], fields: {}, options: [] } : null;
      inOptions = false;
      continue;
    }
    if (!cur) continue;
    if (inOptions && t.startsWith("- ")) {
      cur.options.push(unquote(t.slice(2)));
      continue;
    }
    const kv = t.match(/^([\w-]+):\s*(.*)$/);
    if (!kv) continue;
    inOptions = kv[1] === "options" && kv[2] === "";
    if (kv[1] === "options" && kv[2].startsWith("[")) {
      cur.options.push(...kv[2].replace(/^\[|\]$/g, "").split(",").map(unquote).filter((x) => x));
    } else if (!inOptions) cur.fields[kv[1]] = kv[2];
  }
  flush();
  return out;
}

/** Check dispatch inputs against the declared ones: required present, choices valid, no extras. */
export function checkInputs(
  declared: readonly DispatchInput[],
  given: Record<string, unknown>,
): { ok: true; inputs: Record<string, string> } | { ok: false; message: string } {
  const inputs: Record<string, string> = {};
  for (const k of Object.keys(given)) {
    if (!declared.some((d) => d.name === k)) return { ok: false, message: `unknown input "${k}"` };
  }
  for (const d of declared) {
    const raw = given[d.name];
    const v = raw === undefined || raw === null || raw === "" ? d.default : String(raw);
    if (d.required && v === "") return { ok: false, message: `input "${d.name}" is required` };
    if (d.type === "choice" && v !== "" && !d.options.includes(v)) {
      return { ok: false, message: `input "${d.name}" must be one of ${d.options.join(", ")}` };
    }
    if (d.type === "boolean" && v !== "" && v !== "true" && v !== "false") {
      return { ok: false, message: `input "${d.name}" must be true or false` };
    }
    if (v.length > 1000) return { ok: false, message: `input "${d.name}" is too long` };
    if (v !== "") inputs[d.name] = v;
  }
  return { ok: true, inputs };
}

// ---- pool controls (the runner scheduler integration) ----

/** The pool commands' programs on this machine (absolute; baked as --allow-run). */
export interface PoolPaths {
  readonly pausePool: string;
  /** `""`: no watchdog pass offered. */
  readonly watchdog: string;
  readonly launchctl: string;
  /** The scheduler's launchd label (`""`: no restart offered). */
  readonly launchdLabel: string;
  /** The configuration helper (`""`: no runner settings offered). */
  readonly configHelper: string;
  /** The host drain helper (`""`: no Drain host offered). */
  readonly drainHost: string;
}

/** launchd's control tool. */
export const LAUNCHCTL = "/bin/launchctl";

/** The integration's controls with `~/` expanded, or `null` (not configured, or no home for `~/`). */
export function poolPaths(
  controls: SchedulerControls | null,
  home: string | null,
): PoolPaths | null {
  if (!controls) return null;
  const pausePool = expandHome(controls.pausePool, home);
  const watchdog = controls.watchdog ? expandHome(controls.watchdog, home) : "";
  const configHelper = controls.configHelper ? expandHome(controls.configHelper, home) : "";
  const drainHost = controls.drainHost ? expandHome(controls.drainHost, home) : "";
  if (!pausePool || watchdog === null || configHelper === null || drainHost === null) return null;
  return {
    pausePool,
    watchdog,
    launchctl: LAUNCHCTL,
    launchdLabel: controls.launchdLabel,
    configHelper,
    drainHost,
  };
}

/** A pool command. */
export type PoolControl =
  | { kind: "pause"; pool: string; seconds: number; reason?: string }
  | { kind: "resume"; pool: string }
  | { kind: "restart-scheduler" }
  | { kind: "watchdog-pass" };

/** Pause durations offered (pause-pool.sh caps a pause at 180 s; its own expiry voids it). */
export const PAUSE_SECONDS = [60, 120, 180] as const;

/** A command to run: an exact program and argv (no shell). */
export interface PoolCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly message: string;
  readonly confirmLabel: string;
}

/** A pause's reason, sanitized (letters, digits, ` .,:-`, at most 120 characters). */
function pauseReason(reason: string | undefined): string {
  return (reason ?? "").replace(/[^\w .,:-]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

/** The words a pause / resume dialog shows (the same for both transports). */
const pauseText = (pool: string, seconds: number) =>
  `Pause pool ${pool} for ${seconds} s? No new jobs launch there until it resumes or the pause expires; running jobs go on.`;
const resumeText = (pool: string) =>
  `Resume pool ${pool}? Launches start again on the scheduler's next tick.`;

/** A pool control as a runners API request (docs/contracts/runners-api.md), with its dialog. */
export interface PoolRequest {
  readonly method: "POST";
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly message: string;
  readonly confirmLabel: string;
}

/**
 * Build a pool control's runners API request, or refuse it: the same guardrails as
 * {@linkcode poolCommand} (known pools, the offered durations, a sanitized reason, which reaches the
 * service as `fleet: <reason>` like the script's argv). The API has no scheduler restart or
 * watchdog pass.
 */
export function poolApiRequest(
  c: PoolControl,
): { ok: true; request: PoolRequest } | { ok: false; message: string } {
  const path = (pool: string, verb: string) => `/api/v1/pools/${encodeURIComponent(pool)}/${verb}`;
  switch (c.kind) {
    case "pause": {
      const pool = resolvePoolId(c.pool);
      if (!pool) return { ok: false, message: `unknown pool "${c.pool}"` };
      if (!PAUSE_SECONDS.includes(c.seconds as typeof PAUSE_SECONDS[number])) {
        return { ok: false, message: `a pause is ${PAUSE_SECONDS.join(", ")} seconds` };
      }
      const reason = pauseReason(c.reason);
      return {
        ok: true,
        request: {
          method: "POST",
          path: path(pool, "pause"),
          body: { seconds: c.seconds, reason: reason ? `fleet: ${reason}` : "fleet" },
          message: pauseText(pool, c.seconds),
          confirmLabel: "Pause pool",
        },
      };
    }
    case "resume": {
      const pool = resolvePoolId(c.pool);
      if (!pool) return { ok: false, message: `unknown pool "${c.pool}"` };
      return {
        ok: true,
        request: {
          method: "POST",
          path: path(pool, "resume"),
          body: {},
          message: resumeText(pool),
          confirmLabel: "Resume pool",
        },
      };
    }
    case "restart-scheduler":
      return { ok: false, message: "the runners API has no scheduler restart" };
    case "watchdog-pass":
      return { ok: false, message: "the runners API has no watchdog pass" };
  }
}

/** Build a pool command, or refuse it. */
export function poolCommand(
  c: PoolControl,
  paths: PoolPaths,
  uid: number,
): { ok: true; command: PoolCommand } | { ok: false; message: string } {
  switch (c.kind) {
    case "pause": {
      const pool = resolvePoolId(c.pool);
      if (!pool) return { ok: false, message: `unknown pool "${c.pool}"` };
      if (!PAUSE_SECONDS.includes(c.seconds as typeof PAUSE_SECONDS[number])) {
        return { ok: false, message: `a pause is ${PAUSE_SECONDS.join(", ")} seconds` };
      }
      const reason = pauseReason(c.reason);
      return {
        ok: true,
        command: {
          program: paths.pausePool,
          args: [
            pool,
            "--seconds",
            String(c.seconds),
            ...(reason ? [`fleet: ${reason}`] : ["fleet"]),
          ],
          message: pauseText(pool, c.seconds),
          confirmLabel: "Pause pool",
        },
      };
    }
    case "resume": {
      const pool = resolvePoolId(c.pool);
      if (!pool) return { ok: false, message: `unknown pool "${c.pool}"` };
      return {
        ok: true,
        command: {
          program: paths.pausePool,
          args: ["--resume", pool],
          message: resumeText(pool),
          confirmLabel: "Resume pool",
        },
      };
    }
    case "restart-scheduler":
      if (!paths.launchdLabel) return { ok: false, message: "no scheduler to restart here" };
      if (!Number.isInteger(uid) || uid < 0) return { ok: false, message: "no user id" };
      return {
        ok: true,
        command: {
          program: paths.launchctl,
          args: ["kickstart", "-k", `gui/${uid}/${paths.launchdLabel}`],
          message:
            "Restart the runner scheduler (launchctl kickstart -k)? Running jobs are not ended; launchers are adopted.",
          confirmLabel: "Restart scheduler",
        },
      };
    case "watchdog-pass":
      if (!paths.watchdog) return { ok: false, message: "no watchdog configured here" };
      return {
        ok: true,
        command: {
          program: paths.watchdog,
          args: [],
          message: "Run one watchdog pass now (deadman, hosts, registrations, health)?",
          confirmLabel: "Run watchdog pass",
        },
      };
  }
}

/** The programs pool controls may run, for the baked --allow-run. */
export function poolPrograms(paths: PoolPaths): string[] {
  return [
    paths.pausePool,
    ...(paths.watchdog ? [paths.watchdog] : []),
    ...(paths.launchdLabel ? [paths.launchctl] : []),
    ...(paths.configHelper ? [paths.configHelper] : []),
    ...(paths.drainHost ? [paths.drainHost] : []),
  ];
}

// ---- host controls: drain and resume (docs/contracts/runners-api.md, Hosts) ----

/** A host control. */
export type HostControl =
  | { kind: "drain"; host: string; reason?: string }
  | { kind: "resume"; host: string };

/** A host id: the scheduler's (pool-state `hosts`), never one that reads as a flag. */
export const HOST_ID = /^[A-Za-z0-9_][\w.+-]{0,99}$/;

/** A drain's reason, sanitized (letters, digits, ` .,:-`, at most 300 characters); `fleet` if none. */
export function drainReason(reason: string | undefined): string {
  const r = (reason ?? "").replace(/[^\w .,:-]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
  return r || "fleet";
}

/** An actor for the helper's `--actor` and the API's header; `fleet` when it isn't one. */
const actorOf = (actor: string) => (ACTOR_RE.test(actor) ? actor : "fleet");

/** The dialog a host control shows (the same for both transports), or why it is refused. */
export function hostDialog(
  c: HostControl,
): { ok: true; message: string; confirmLabel: string } | { ok: false; message: string } {
  if (!HOST_ID.test(c.host)) {
    return { ok: false, message: `"${dialogText(c.host, 40)}" isn't a host` };
  }
  return c.kind === "drain"
    ? {
      ok: true,
      message:
        `Drain host ${c.host}? Running jobs finish; nothing new launches on any of its pools until you resume it. A drain doesn't expire.`,
      confirmLabel: "Drain host",
    }
    : {
      ok: true,
      message:
        `Resume host ${c.host}? Launches start again on its pools on the scheduler's next tick.`,
      confirmLabel: "Resume host",
    };
}

/** The drain helper's argv for a host control (no shell; the host checked by the caller). */
export function hostArgs(c: HostControl, actor: string): string[] {
  return c.kind === "drain"
    ? [c.host, "--reason", drainReason(c.reason), "--actor", actorOf(actor)]
    : ["--resume", c.host, "--actor", actorOf(actor)];
}

/** A host control as a runners API request (the actor goes in its header). */
export function hostApiRequest(
  c: HostControl,
): { method: "POST"; path: string; body: Readonly<Record<string, unknown>> } {
  const path = `${API_PREFIX}/hosts/${encodeURIComponent(c.host)}/${c.kind}`;
  return c.kind === "drain"
    ? { method: "POST", path, body: { reason: drainReason(c.reason) } }
    : { method: "POST", path, body: {} };
}

/** What a host drain or resume came to, the same for both transports. */
export interface HostOutcome {
  /** `ok`: done or already so (`changed: false`); `not_found`: an unknown host; else it failed. */
  readonly code: "ok" | "not_found" | "failed";
  readonly changed: boolean;
  /** The scheduler's words (first line, at most 200 characters). */
  readonly message: string;
  /** The helper's exit code (the API's error mapped to it; -1: no answer). */
  readonly exit: number;
  /** A drain's start (epoch ms) and the jobs still running, when the API says. */
  readonly since?: number;
  readonly running?: number;
}

/** The two host controls over one transport. */
export interface HostTransport {
  drainHost(host: string, reason: string, actor: string): Promise<HostOutcome>;
  resumeHost(host: string, actor: string): Promise<HostOutcome>;
}

const firstLine = (s: string) =>
  s.split("\n").map((l) => l.trim()).filter(Boolean)[0]?.slice(0, 200) ?? "";

/**
 * A drain helper's exit as an outcome: 0 done, 2 an unknown host (`not_found`), 3 already in that
 * state (`changed: false`), anything else a failure.
 */
export function hostExitOutcome(code: number, out: string): HostOutcome {
  const message = firstLine(out);
  if (code === 0) return { code: "ok", changed: true, message, exit: 0 };
  if (code === 3) return { code: "ok", changed: false, message, exit: 3 };
  if (code === 2) return { code: "not_found", changed: false, message, exit: 2 };
  return { code: "failed", changed: false, message, exit: code };
}

/** The exec transport: the drain helper, by exact path with argv (no shell). */
export function execHostTransport(
  program: string,
  run: (program: string, args: readonly string[]) => Promise<{ code: number; out: string }>,
): HostTransport {
  const go = async (c: HostControl, actor: string) => {
    const r = await run(program, hostArgs(c, actor));
    return hostExitOutcome(r.code, r.out);
  };
  return {
    drainHost: (host, reason, actor) => go({ kind: "drain", host, reason }, actor),
    resumeHost: (host, actor) => go({ kind: "resume", host }, actor),
  };
}

/** The HTTP transport: `POST /api/v1/hosts/{host}/drain | resume` (integrations.runners). */
export function apiHostTransport(client: RunnersClient): HostTransport {
  const go = async (c: HostControl, actor: string): Promise<HostOutcome> => {
    const res = await client.request({ ...hostApiRequest(c), actor: actorOf(actor) });
    const j = typeof res.json === "object" && res.json !== null
      ? res.json as Record<string, unknown>
      : {};
    if (res.error) {
      const message = firstLine(res.error.message);
      if (res.error.code === "not_found") {
        return { code: "not_found", changed: false, message, exit: 2 };
      }
      return {
        code: "failed",
        changed: false,
        message,
        exit: res.status === 0 || res.error.code === "bad_response"
          ? -1
          : exitCodeFor(res.error.code, res.status),
      };
    }
    const changed = j.changed !== false;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const since = num(j.since);
    const running = num(j.running);
    return {
      code: "ok",
      changed,
      message: firstLine(typeof j.message === "string" ? j.message : ""),
      exit: changed ? 0 : 3,
      ...(since !== undefined ? { since: since * 1000 } : {}),
      ...(running !== undefined ? { running } : {}),
    };
  };
  return {
    drainHost: (host, reason, actor) => go({ kind: "drain", host, reason }, actor),
    resumeHost: (host, actor) => go({ kind: "resume", host }, actor),
  };
}
