// The `ci` MCP server: the one contract agents use to touch GitHub Actions
// (docs/ci-dispatch-contract.md). Reads come from Fleet's cache first (snapshot.json) and
// GitHub for the rest; mutations are guarded (a dispatch only on the SHA the caller pushed, never a
// release gate on a [skip ci] head, never a ref the runner allowlist refuses, an identical in-flight
// dispatch answered with its run; a re-run re-runs the runner picker so routing is fresh, never a
// protected run's passing jobs; a cancel never on a protected branch nor another agent's run without
// superseded_by), and each is written to the audit log (`ci-audit.log` in the runner scheduler's
// folder with `--runners-dir`, else in Fleet's data folder), which Fleet turns into an event and
// shows on the run's card. Dispatch, re-run and cancel work without a scheduler; its extras (slot
// files, the allowlist, tunables, a shared budget, flake-hunt markers) apply when given.
//
// Nothing blocks: every tool answers within 60 s, except ci_wait (at most 300 s, then
// `still_running`). ci_watch returns a watch id at once; its outcome (the first failure, or
// completion) is recorded as a Fleet event (`ci-notices.jsonl`, which Fleet logs; fleet_events and
// fleet-stream carry it), and the Fleet plugin's hooks add it to the Claude Code session that used
// the owner. Other MCP clients also get an MCP `notifications/message` (logger `ci`).
//
//   deno run --no-config --no-prompt --allow-read=<data dir>[,<runners dir>,<allowlist>,<tunables>],<gh> \
//     --allow-write=<the four ledger files> --allow-net=api.github.com,<log hosts> --allow-run=<gh> \
//     --allow-env=GH_TOKEN,GITHUB_TOKEN mcp/ci-mcp.ts --data-dir <data dir> \
//     [--runners-dir <runners dir>] [--allowlist <file>] [--tunables <file>] \
//     [--shared-budget <name>:<pool,pool>:<KEY|N>]
//
// (`deno run --no-config mcp/ci-mcp.ts <the same flags> --print-command` prints that line, with every
// grant, as JSON argv.) Zero dependencies: newline-delimited JSON-RPC 2.0 over stdio, like
// mcp/fleet-mcp.ts.

import {
  INVALID_REQUEST,
  onNotification,
  progressFor,
  protocolFor,
  rpcRequest,
  serveLines,
} from "./stdio.ts";
import { LOG_HOSTS } from "../lib/github.ts";
import { fleetDataDir, grantedEnv } from "../lib/data-dir.ts";
import { GH_PATHS } from "../lib/deno-host.ts";
import { ArgError, type FullGate, optInt, optStr, ownerArg, parseFullGate } from "./ci-guards.ts";
import { ciGitHub, GitHubError } from "./ci-github.ts";
import { CI_AUDIT_FILE, CI_NOTICES_FILE } from "../lib/ci-ledger.ts";
import {
  type CiDeps,
  ciLedgerDirOf,
  type CiPaths,
  CiTools,
  fileDeps,
  type RunState,
  type SharedBudget,
} from "./ci-tools.ts";
import { UNTRUSTED_NOTE } from "./fleet-mcp.ts";

const SERVER_VERSION = "0.2.4";

/** Every tool but ci_wait answers within this (the contract says 60 s). */
const TOOL_DEADLINE_MS = 55_000;
/** ci_wait's longest wait, and its default. */
const MAX_WAIT_S = 300;
const DEFAULT_WAIT_S = 120;
/** How often a watch / wait re-reads Fleet's cache. */
const TICK_MS = 3_000;
/** A run missing from a fresh cache is asked of GitHub at most this often (ci_watch / ci_wait). */
const GH_EVERY_MS = 60_000;
/** Watches per server, and how long one lives by default / at most. */
const MAX_WATCHES = 25;
const DEFAULT_WATCH_S = 6 * 3600;
const MAX_WATCH_S = 24 * 3600;

const ownerProp = {
  type: "string",
  description: "Your agent id (letters, digits, ._:@/-): who the run belongs to.",
};
const repoProp = {
  type: "string",
  description: "owner/name (or just name when Fleet watches one owner). Optional when Fleet's " +
    "cache holds the run.",
};

export const TOOLS = [
  {
    name: "ci_status",
    description:
      "One workflow run now (live from GitHub): status, conclusion, protected branch or not, its " +
      "owner and purpose when dispatched through ci_dispatch, job counts, and every job with its " +
      "runner, pool, queue wait, duration, picker flag, and for a failed job the failed step and " +
      "its check-run annotations (failures first, ≤ 5) — usually enough without the log. USE IT " +
      "once per question about one run (it calls GitHub); for lists use fleet_runs / fleet_jobs " +
      "(Fleet's cache), and to wait use ci_watch / ci_wait / fleet_wait — never call it in a " +
      "loop. " + UNTRUSTED_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "integer" },
        repo: repoProp,
        include_passed: {
          type: "boolean",
          description:
            "Include completed passed/skipped jobs (defaults to false automatically when a run " +
            "has > 25 jobs so large matrices stay compact).",
        },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_logs",
    description:
      "A job's log excerpt (redacted, timestamps stripped): the last `tail` lines (default 150, " +
      "≤ 1000), or with `grep` (a regular expression, case-insensitive unless case_sensitive) the " +
      "matching lines with `context` lines around each (default 2, ≤ 10), at most `max_matches` " +
      "(default 40, ≤ 200), numbered. A job that did not succeed also gets `failed_tests`: the " +
      "failed test names its log shows (cargo / Deno test, TAP, FAIL lines; ≤ 100), so the names " +
      "need no grep. GitHub serves a job's log only once the job completes: " +
      "before that the answer says `available: false` and when it will be. USE IT after a " +
      "failure (ci_status / fleet_jobs name the failed job); use grep rather than a large tail. " +
      "Never `gh run view --log` instead. " + UNTRUSTED_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "integer" },
        repo: repoProp,
        grep: { type: "string" },
        case_sensitive: { type: "boolean", default: false },
        context: { type: "integer", minimum: 0, maximum: 10, default: 2 },
        tail: { type: "integer", minimum: 1, maximum: 1000, default: 150 },
        max_matches: { type: "integer", minimum: 1, maximum: 200, default: 40 },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_capacity",
    description:
      "Runner capacity from Fleet's cache and the scheduler's health file (no GitHub call): per " +
      "pool health, slots, busy, free, queued and the oldest queue wait; GitHub-hosted families " +
      "(macos / ubuntu / windows) with running / queued counts and `saturated` (a job queued ≥ 3 " +
      "min: GitHub's concurrency cap); a machine's shared VM budget when configured; the " +
      "scheduler's health. Check `stale` first. USE IT before dispatching to pick a moment or a " +
      "pool; to be told when capacity frees up, use fleet_watch_idle, not a loop on this.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ci_watch",
    description:
      "Subscribe to runs WITHOUT blocking: returns a watch id at once. When `until` is reached " +
      "(`any_failure`, the default: the first failed job of any run, or all completed; " +
      "`completed`: all completed) the outcome is recorded as a Fleet event addressed to `owner` " +
      "(text `ci[<owner>] watch <id>: …`, kind `action`; fleet_events, the event stream). In " +
      "Claude Code with the Fleet plugin it is added to the session's context at its next tool " +
      "call or when it stops; other MCP clients get notifications/message (logger `ci`). Note " +
      "that in Antigravity, hooks do not wake an idle turn: also launch a background " +
      "`fleet-mcp-launch.ts stream --run-id <id> --until any_failure` (exits 0 on trigger) " +
      "instead of setting timers. Watches " +
      `live in this server process, at most ${MAX_WATCHES}, for expires_in_s (default 6 h, ≤ 24 h). ` +
      "Use ci_wait with the watch id for a bounded check. USE IT right after ci_dispatch / " +
      "ci_rerun (their answer's `next` says how). Never write a watch loop, a sleep loop or " +
      "`gh run watch` instead; a session that ends drops its watches.",
    inputSchema: {
      type: "object",
      properties: {
        run_ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 20 },
        repo: repoProp,
        until: { type: "string", enum: ["any_failure", "completed"], default: "any_failure" },
        owner: ownerProp,
        notify: { type: "boolean", default: true, description: "Send the MCP notification." },
        expires_in_s: { type: "integer", minimum: 60, maximum: MAX_WATCH_S },
      },
      required: ["run_ids", "owner"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_wait",
    description:
      `Wait for runs (or a watch) at most timeout_s (default ${DEFAULT_WAIT_S}, ≤ ${MAX_WAIT_S}): ` +
      "returns `triggered: failure | completed` with the runs' state, or `still_running` when the " +
      "time is up — then do other work, or prefer ci_watch. The only ci tool that may take over " +
      "60 s. Don't call it back to back to wait for hours: ci_watch (or fleet_wait, up to 30 " +
      "min per call) is for that.",
    inputSchema: {
      type: "object",
      properties: {
        run_ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 20 },
        watch_id: { type: "string" },
        repo: repoProp,
        until: { type: "string", enum: ["any_failure", "completed"], default: "any_failure" },
        timeout_s: { type: "integer", minimum: 1, maximum: MAX_WAIT_S, default: DEFAULT_WAIT_S },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ci_dispatch",
    description:
      "Dispatch a workflow (workflow_dispatch), guarded: refused unless `ref` (a branch or tag) " +
      "is at `expect_sha` on GitHub (push first; a stale head is never dispatched); refused when " +
      "the runner scheduler's allowlist would refuse the ref on any pool — the " +
      "answer names the prefixes accepted (unlisted_ref_ok: true only for a workflow that can't " +
      "reach the narrow pools); refused for purpose `release-gate` when the head commit carries " +
      "[skip ci]; a full test gate (the server's --full-gate list) is refused unless a clean " +
      "flake hunt passed on that exact commit (a targeted run, inputs.only, is allowed). An " +
      "identical dispatch (repo, workflow, ref, SHA, inputs) still in flight is answered with its " +
      "run id (`deduped: true`) instead of a new run. Records owner and purpose (audit log, a " +
      "Fleet event, the run's card). Returns `run_id` / `run_ids` (GitHub names the run, else it " +
      "is found by SHA within a bounded wait) and `next`: watch it with ci_watch at once. ALWAYS " +
      "dispatch through this, never `gh workflow run`; pass the same `owner` everywhere so " +
      "fleet_events / fleet-stream `--owner` show only your work.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name." },
        workflow: { type: "string", description: "Workflow file name (ci.yml) or id." },
        ref: { type: "string", description: "Branch or tag." },
        inputs: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
        expect_sha: { type: "string", description: "The SHA you pushed (7–40 hex)." },
        purpose: { type: "string", enum: ["pre-test", "release-gate", "diagnostic", "rerun"] },
        owner: ownerProp,
        unlisted_ref_ok: { type: "boolean", default: false },
        prune_superseded: {
          type: "boolean",
          default: false,
          description:
            "After dispatching, cancel older non-tip runs of the same workflow on this branch " +
            "through the guarded ci_cancel_superseded path.",
        },
      },
      required: ["repo", "workflow", "ref", "expect_sha", "purpose", "owner"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_rerun",
    description:
      'Re-run a finished run\'s jobs. `jobs`: "failed" (default) or job ids (GitHub takes one ' +
      "job, with the jobs that need it, or every failed job, per call). With `reroute` (default " +
      "true) and a runner-picker job in the run, the picker is re-run instead, so GitHub re-runs " +
      "every job that needs it with routing computed afresh (a job stranded on a saturated GitHub " +
      "family can move to our pools); the answer counts the passing jobs that re-run and, when " +
      "the picker's policy variable is set, `hosted_saturation`: the GitHub-hosted families the " +
      "picker will keep this run off. On a " +
      "protected branch passing jobs are never re-run: reroute is skipped and a passing job id is " +
      "refused. A full-gate run (see ci_dispatch) re-runs only on a commit the flake hunt passed. " +
      "Audited like every mutation. Use it, never `gh run rerun`; then ci_watch the run.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "integer" },
        repo: repoProp,
        jobs: {
          oneOf: [
            { type: "string", enum: ["failed"] },
            { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 50 },
          ],
          default: "failed",
        },
        reroute: { type: "boolean", default: true },
        owner: ownerProp,
        purpose: {
          type: "string",
          enum: ["pre-test", "release-gate", "diagnostic", "rerun"],
          default: "rerun",
        },
      },
      required: ["run_id", "owner"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_cancel",
    description:
      "Cancel a run, guarded: refused on a protected branch (the repo's default branch and " +
      "Fleet's protected-branch rules; the exception is a superseded push run, or your own " +
      "workflow_dispatch run, on a commit that is no longer the branch's tip, with `superseded_by` " +
      "naming a newer run of the same workflow on that branch), and refused for a run another " +
      "agent dispatched unless `superseded_by` names the run that replaces it. `reason` is required " +
      "and logged (audit log and a Fleet event). Never `gh run cancel` around this.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "integer" },
        repo: repoProp,
        reason: { type: "string" },
        superseded_by: { type: "integer" },
        force: {
          type: "boolean",
          description:
            "GitHub's force-cancel, for a run whose jobs kept running after a cancel (jobs " +
            "under an always() condition). Refused unless a plain ci_cancel of this run went " +
            "through first.",
        },
        owner: ownerProp,
      },
      required: ["run_id", "reason", "owner"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_cancel_superseded",
    description:
      "Atomically find and cancel every older non-tip active run on a branch that has a newer " +
      "run of the same workflow at a different commit. Each cancel runs through ci_cancel's full " +
      "guards and audit log (tip runs are never cancelled; pass dry_run: true to preview).",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoProp,
        branch: { type: "string", description: "Branch name to prune obsolete runs on." },
        workflow: { type: "string", description: "Optional workflow name, file, or id filter." },
        reason: { type: "string" },
        owner: ownerProp,
        dry_run: { type: "boolean", default: false },
      },
      required: ["branch", "reason", "owner"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_diagnose",
    description:
      "One-call failure diagnosis for a run: fetches annotations and logs for failed jobs " +
      "(capped at max_jobs, default 8, ≤ 20), extracts compiler/test diagnostics and failed test " +
      "names, deduplicates identical failures across matrix legs into clusters, and attaches " +
      "historical flake hints from Fleet's 14-day history. " + UNTRUSTED_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "integer" },
        repo: repoProp,
        max_jobs: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "ci_gate_check",
    description:
      "Check release-gate readiness for an exact commit SHA across a list of required workflows " +
      "(and optional required job name prefixes) in one call: returns ready, passed, in_progress, " +
      "failed, missing, and blocking_reasons.",
    inputSchema: {
      type: "object",
      properties: {
        repo: repoProp,
        sha: { type: "string", description: "Commit SHA (7–40 hex)." },
        workflows: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 30,
          description:
            "Required workflow names or filenames (e.g. ['denext tests', 'denext runtime']).",
        },
        require_no_failures: {
          type: "boolean",
          default: true,
          description: "Fail readiness if any gated workflow has a failed run on this SHA.",
        },
        required_jobs: {
          type: "array",
          items: { type: "string" },
          maxItems: 30,
          description:
            "Optional job name prefixes/exact names that must all be completed and green.",
        },
      },
      required: ["sha", "workflows"],
      additionalProperties: false,
    },
  },
] as const;

type Json = Record<string, unknown>;
type Send = (msg: Json) => void;
type Until = "any_failure" | "completed";

/** A watch's (or a wait's) verdict over the runs' states. */
export function verdict(
  states: readonly (RunState | null)[],
  until: Until,
): "failure" | "completed" | null {
  if (
    until === "any_failure" && states.some((s) => s && (s.failed_jobs.length > 0 || isFailed(s)))
  ) {
    return "failure";
  }
  return states.length > 0 && states.every((s) => s?.status === "completed") ? "completed" : null;
}

const NOTIFY_LEVEL = { failure: "error", expired: "warning", completed: "notice" } as const;

/** The runs a fired watch writes a notice for: the failed one, else every run known. */
function noticeRuns(last: readonly (RunState | null)[], outcome: string): RunState[] {
  const known = last.filter((s): s is RunState => s !== null);
  const failed = known.find((s) => s.failed_jobs.length > 0 || isFailed(s));
  return outcome === "failure" && failed ? [failed] : known;
}

const isFailed = (s: RunState) =>
  s.status === "completed" &&
  ["failure", "timed_out", "startup_failure"].includes(s.conclusion ?? "");

interface Watch {
  readonly id: string;
  readonly owner: string;
  readonly repo: string | null;
  readonly runIds: readonly number[];
  readonly until: Until;
  readonly notify: boolean;
  readonly expiresAt: number;
  readonly send: Send;
  last: (RunState | null)[];
}

const LOG_LEVELS = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
];

/** Server options (tests shorten the clock). */
export interface CiServerOptions {
  readonly tickMs?: number;
  readonly ghEveryMs?: number;
  readonly toolDeadlineMs?: number;
  readonly newId?: () => string;
}

/** The server over `tools`: `handle` answers one JSON-RPC message. */
export function createCiMcp(tools: CiTools, options: CiServerOptions = {}) {
  const deps = tools.deps;
  const tickMs = options.tickMs ?? TICK_MS;
  const ghEvery = options.ghEveryMs ?? GH_EVERY_MS;
  const deadlineMs = options.toolDeadlineMs ?? TOOL_DEADLINE_MS;
  const newId = options.newId ?? (() => crypto.randomUUID().slice(0, 8));
  const serverAc = new AbortController();
  const inflight = new Map<string | number, AbortController>();
  const watches = new Map<string, Watch>();
  let logLevel: number | null = null;
  let ticker: number | null = null;

  const states = (
    repo: string | null,
    ids: readonly number[],
    every: number,
    signal?: AbortSignal,
  ) => Promise.all(ids.map((id) => tools.runState(repo, id, every, signal).catch(() => null)));

  /** A watch reached its end: the notification (when asked for), then a notice per run. */
  async function fire(w: Watch, outcome: "failure" | "completed" | "expired") {
    if (serverAc.signal.aborted || !watches.has(w.id)) return;
    watches.delete(w.id);
    const level = NOTIFY_LEVEL[outcome];
    if (w.notify && (logLevel === null || LOG_LEVELS.indexOf(level) >= logLevel)) {
      const runs = w.last.map((s, i) => s ?? { run_id: w.runIds[i], status: "unknown" });
      w.send({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level, logger: "ci", data: { watch_id: w.id, owner: w.owner, outcome, runs } },
      });
    }
    for (const s of noticeRuns(w.last, outcome)) {
      if (serverAc.signal.aborted) return;
      await tools.notice({
        watch_id: w.id,
        owner: w.owner,
        repo: s.repo,
        run_id: s.run_id,
        outcome,
        conclusion: s.conclusion,
        failed_jobs: s.failed_jobs,
        url: s.html_url,
      });
    }
  }

  /** One pass over the watches (a pass already running is awaited first, then a new one runs). */
  async function pass() {
    if (serverAc.signal.aborted) return;
    for (const w of [...watches.values()]) {
      if (serverAc.signal.aborted || !watches.has(w.id)) break;
      w.last = await states(w.repo, w.runIds, ghEvery, serverAc.signal);
      if (serverAc.signal.aborted || !watches.has(w.id)) break;
      const v = verdict(w.last, w.until);
      if (v) await fire(w, v);
      else if (deps.now() >= w.expiresAt) await fire(w, "expired");
    }
    if ((watches.size === 0 || serverAc.signal.aborted) && ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  let running: Promise<void> | null = null;
  async function tick(): Promise<void> {
    if (serverAc.signal.aborted) return;
    while (running) await running.catch(() => {});
    if (serverAc.signal.aborted) return;
    running = pass().finally(() => (running = null));
    await running;
  }

  async function watch(args: Json, send: Send) {
    if (serverAc.signal.aborted) throw new ArgError("the ci server is closed");
    const owner = ownerArg(args);
    const ids = runIdsArg(args, true)!;
    const until = untilArg(args);
    const repo = await tools.resolveRepo(args, ids[0]);
    if (serverAc.signal.aborted) throw new ArgError("the ci server is closed");
    const ttl = Math.min(optInt(args, "expires_in_s") ?? DEFAULT_WATCH_S, MAX_WATCH_S);
    if (watches.size >= MAX_WATCHES) {
      throw new ArgError(`at most ${MAX_WATCHES} watches per server`);
    }
    const w: Watch = {
      id: `w-${newId()}`,
      owner,
      repo,
      runIds: ids,
      until,
      notify: args.notify !== false,
      expiresAt: deps.now() + ttl * 1000,
      send,
      last: [],
    };
    watches.set(w.id, w);
    // The interval skips a beat while a pass is still running.
    ticker ??= setInterval(() => {
      if (!running && !serverAc.signal.aborted) void tick().catch(() => {});
    }, tickMs) as unknown as number;
    // The first look right away (in the background: this call returns at once).
    queueMicrotask(() => {
      if (!serverAc.signal.aborted) void tick().catch(() => {});
    });
    return {
      watch_id: w.id,
      owner,
      run_ids: ids,
      until,
      expires_at: new Date(w.expiresAt).toISOString(),
      delivery: "a Fleet event `ci[" + owner + "] watch " + w.id + ": …` (fleet_events, " +
        "fleet-stream); in Claude Code with the Fleet plugin, added to this session's context at " +
        "the next tool call or at Stop; other MCP clients: notifications/message (logger ci). " +
        "For a bounded check, ci_wait with this watch_id.",
    };
  }

  async function wait(args: Json, signal: AbortSignal, progress: (s: number) => void) {
    const timeoutS = Math.min(optInt(args, "timeout_s") ?? DEFAULT_WAIT_S, MAX_WAIT_S);
    const watchId = optStr(args, "watch_id", 40);
    let ids: readonly number[];
    let until: Until;
    let repo: string | null;
    if (watchId) {
      const w = watches.get(watchId);
      if (!w) {
        throw new ArgError(
          `no active watch ${watchId} in this server (fired, expired or another session's)`,
        );
      }
      ids = w.runIds;
      until = w.until;
      repo = w.repo;
    } else {
      ids = runIdsArg(args, true)!;
      until = untilArg(args);
      repo = await tools.resolveRepo(args, ids[0]);
    }
    const start = deps.now();
    const end = start + timeoutS * 1000;
    let lastProgress = start;
    let last: (RunState | null)[] = [];
    while (true) {
      last = await states(repo, ids, Math.min(ghEvery, 30_000), signal);
      const v = verdict(last, until);
      const t = deps.now();
      if (v) return { triggered: v, waited_s: Math.round((t - start) / 1000), runs: last };
      if (t >= end || signal.aborted) {
        return {
          triggered: "still_running",
          waited_s: Math.round((t - start) / 1000),
          runs: last,
          hint: "Still running: do other work and check again, or ci_watch to be told the outcome.",
        };
      }
      if (t - lastProgress >= 25_000) {
        lastProgress = t;
        progress(Math.round((t - start) / 1000));
      }
      await deps.sleep(Math.min(tickMs, end - t), signal);
    }
  }

  async function callTool(
    name: string,
    args: Json,
    send: Send,
    signal: AbortSignal,
    progress: (s: number) => void,
  ) {
    switch (name) {
      case "ci_status":
        return await tools.status(args, signal);
      case "ci_logs":
        return await tools.logs(args, signal);
      case "ci_capacity":
        return await tools.capacity();
      case "ci_watch":
        return await watch(args, send);
      case "ci_wait":
        return await wait(args, signal, progress);
      case "ci_dispatch":
        return await tools.dispatch(args, signal);
      case "ci_rerun":
        return await tools.rerun(args, signal);
      case "ci_cancel":
        return await tools.cancel(args, signal);
      case "ci_cancel_superseded":
        return await tools.cancelSuperseded(args, signal);
      case "ci_diagnose":
        return await tools.diagnose(args, signal);
      case "ci_gate_check":
        return await tools.gateCheck(args, signal);
      default:
        throw new ArgError(`unknown tool ${name}`);
    }
  }

  /** A tools/call's result (an error result for a refusal, a failure or the deadline). */
  async function toolsCall(id: string | number, params: Json, send: Send): Promise<Json> {
    const name = String(params.name ?? "");
    const raw = params.arguments;
    const args = (typeof raw === "object" && raw !== null ? raw : {}) as Json;
    const progress = progressFor(send, params);
    const ac = new AbortController();
    inflight.set(id, ac);
    // Every tool but ci_wait is cut off before 60 s (ci_wait bounds itself at 300 s).
    const limit = name === "ci_wait" ? null : setTimeout(() => ac.abort(), deadlineMs);
    try {
      const result = await callTool(name, args, send, ac.signal, progress);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 1) }] };
    } catch (err) {
      return {
        content: [{ type: "text", text: errorText(err, ac.signal.aborted) }],
        isError: true,
      };
    } finally {
      if (limit !== null) clearTimeout(limit);
      inflight.delete(id);
    }
  }

  async function handle(msg: unknown, send: Send): Promise<Json | null> {
    const rq = rpcRequest(msg);
    if (!rq) return INVALID_REQUEST;
    const { id, method, params, reply, fail } = rq;
    if (id === undefined) {
      onNotification(rq, inflight);
      return null;
    }
    switch (method) {
      case "initialize": {
        return reply({
          protocolVersion: protocolFor(params),
          capabilities: { tools: { listChanged: false }, logging: {} },
          serverInfo: { name: "ci", version: SERVER_VERSION },
          instructions:
            "The one way to touch GitHub Actions: ci_dispatch / ci_rerun / ci_cancel are guarded " +
            "and audited (always pass your agent id as `owner`), ci_status / ci_logs / ci_capacity " +
            "read, ci_watch subscribes without blocking (the outcome is recorded as a Fleet event, " +
            "fleet_events; with the Fleet plugin in Claude Code it reaches the session at its next " +
            "tool call or at Stop; other clients get notifications/message), ci_wait waits at most " +
            "300 s. Never write watch loops or block on CI. " +
            UNTRUSTED_NOTE,
        });
      }
      case "ping":
        return reply({});
      case "logging/setLevel": {
        const i = LOG_LEVELS.indexOf(String(params.level));
        if (i < 0) return fail(-32602, `level must be one of ${LOG_LEVELS.join(", ")}`);
        logLevel = i;
        return reply({});
      }
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call":
        return reply(await toolsCall(id, params, send));
      default:
        return fail(-32601, `method not found: ${method}`);
    }
  }

  return {
    handle,
    /** The active watches (tests). */
    watches: () =>
      [...watches.values()].map((w) => ({ id: w.id, owner: w.owner, runIds: w.runIds })),
    /** Run one watch pass now (tests). */
    tick,
    /** Abort everything and drop the watches (stdin closed). */
    close: () => {
      serverAc.abort();
      inflight.forEach((ac) => ac.abort());
      watches.clear();
      if (ticker !== null) clearInterval(ticker);
      ticker = null;
    },
  };
}

function errorText(err: unknown, aborted: boolean): string {
  if (err instanceof ArgError) return err.message;
  if (aborted) {
    return "Stopped: the call took too long (GitHub slow?). Nothing beyond what an audit line says was done; retry.";
  }
  if (err instanceof GitHubError) return `GitHub: ${err.message}`;
  return "The ci server failed to answer (files or GitHub unreachable).";
}

function runIdsArg(args: Json, required: boolean): number[] | null {
  const v = args.run_ids;
  if (v === undefined || v === null) {
    if (required) throw new ArgError("run_ids is required");
    return null;
  }
  if (!Array.isArray(v) || v.length === 0 || v.length > 20) {
    throw new ArgError("run_ids must list 1–20 run ids");
  }
  return v.map((x) => {
    if (typeof x !== "number" || !Number.isSafeInteger(x) || x <= 0) {
      throw new ArgError("run_ids must hold run ids");
    }
    return x;
  });
}

function untilArg(args: Json): Until {
  const u = args.until ?? "any_failure";
  if (u !== "any_failure" && u !== "completed") {
    throw new ArgError("until must be any_failure or completed");
  }
  return u;
}

/** Serve MCP over stdin / stdout until stdin closes. */
function serveStdio(tools: CiTools, options: CiServerOptions = {}): Promise<void> {
  const server = createCiMcp(tools, options);
  return serveLines({ handle: server.handle, close: server.close });
}

const USAGE =
  "usage: ci-mcp.ts [--data-dir <Fleet data dir>] [--runners-dir <runner scheduler dir>] " +
  "[--allowlist <allowlist.json>] [--tunables <file>] [--shared-budget <name>:<pool,pool>:<KEY|N>] " +
  "[--full-gate <owner/name>:<workflow file>]... [--print-command]";

/** Every value of a repeatable flag. */
function flags(args: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) out.push(args[++i]);
    else if (args[i].startsWith(`${name}=`)) out.push(args[i].slice(name.length + 1));
  }
  return out;
}

/** A flag's value (`--flag v` or `--flag=v`). */
function flag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

/** `--shared-budget <name>:<pool,pool>:<KEY|N>` (the maximum: a tunables key or a number). */
export function parseSharedBudget(v: string | undefined): SharedBudget | null | string {
  if (v === undefined) return null;
  const m = /^([\w.-]{1,40}):([\w.,-]{1,400}):([A-Za-z_][A-Za-z0-9_]{0,63}|\d{1,4})$/.exec(v);
  if (!m) return `--shared-budget must be <name>:<pool,pool>:<KEY|N>\n${USAGE}`;
  return {
    name: m[1],
    pools: m[2].split(",").filter(Boolean),
    max: /^\d+$/.test(m[3]) ? Number(m[3]) : m[3],
  };
}

/** Reject paths that could inject extra Deno permission roots (`,`) or traverse (`..`). */
function safeFlagPath(p: string): boolean {
  if (!p || /[,\0\r\n]/.test(p)) return false;
  return !p.split(/[\\/]/).includes("..");
}

/**
 * The paths from the arguments (`--data-dir` defaults to this OS's Fleet data folder, from the
 * environment variables already granted). Without `--runners-dir` every tool works: the ledger
 * lives in the data folder and the scheduler's extras are left out.
 */
export function ciPathsFromArgs(args: readonly string[]): CiPaths | string {
  const dataDir = flag(args, "--data-dir") ?? fleetDataDir(Deno.build.os, grantedEnv);
  if (!dataDir) return USAGE;
  const runnersDir = flag(args, "--runners-dir") ?? null;
  const allowlist = flag(args, "--allowlist") ?? null;
  const tunables = flag(args, "--tunables") ?? null;
  for (
    const [name, value] of [
      ["--data-dir", dataDir],
      ["--runners-dir", runnersDir],
      ["--allowlist", allowlist],
      ["--tunables", tunables],
    ] as const
  ) {
    if (value !== null && !safeFlagPath(value)) {
      return `${name} must not contain commas, control characters, or '..' segments\n${USAGE}`;
    }
  }
  const shared = parseSharedBudget(flag(args, "--shared-budget"));
  if (typeof shared === "string") return shared;
  const fullGates: FullGate[] = [];
  for (const v of flags(args, "--full-gate")) {
    const g = parseFullGate(v);
    if (typeof g === "string") return `${g}\n${USAGE}`;
    fullGates.push(g);
  }
  return {
    dataDir,
    runnersDir,
    allowlist,
    tunables,
    shared,
    fullGates,
  };
}

/**
 * The gh paths `gh auth token` may run from on `os` (read for the stat, run for the token): the
 * same per-OS list the token lookup tries (lib/deno-host.ts).
 */
export function ghBins(os: string = Deno.build.os): readonly string[] {
  return GH_PATHS[os] ?? [];
}

/**
 * The least-privilege command that runs this server for `paths`, for an MCP client's config:
 * reads only its files, writes only the ledger files (in the runner scheduler's folder, else in
 * the data folder), talks only to GitHub's API and log hosts, runs only gh.
 */
export function serverCommand(
  paths: CiPaths,
  script: string,
  os: string = Deno.build.os,
): string[] {
  const r = paths.runnersDir?.replace(/[\\/]+$/, "");
  const gh = ghBins(os);
  const reads = [paths.dataDir, r, paths.allowlist, paths.tunables, ...gh]
    .filter((x): x is string => !!x);
  const ledger = ciLedgerDirOf(paths);
  const sep = ledger.endsWith("/") || ledger.endsWith("\\") ? "" : "/";
  const writes = [CI_AUDIT_FILE, CI_NOTICES_FILE]
    .flatMap((f) => [`${ledger}${sep}${f}`, `${ledger}${sep}${f}.1`]);
  const out = [
    "deno",
    "run",
    "--no-config",
    "--no-prompt",
    `--allow-read=${reads.join(",")}`,
    `--allow-write=${writes.join(",")}`,
    `--allow-net=${NET_HOSTS.join(",")}`,
    ...(gh.length ? [`--allow-run=${gh.join(",")}`] : []),
    "--allow-env=GH_TOKEN,GITHUB_TOKEN",
    script,
    "--data-dir",
    paths.dataDir,
  ];
  if (r) out.push("--runners-dir", r);
  if (paths.allowlist) out.push("--allowlist", paths.allowlist);
  if (paths.tunables) out.push("--tunables", paths.tunables);
  if (paths.shared) {
    out.push(
      "--shared-budget",
      `${paths.shared.name}:${paths.shared.pools.join(",")}:${paths.shared.max}`,
    );
  }
  for (const g of paths.fullGates ?? []) out.push("--full-gate", `${g.repo}:${g.workflow}`);
  return out;
}

/** The live deps. */
function liveDeps(paths: CiPaths): CiDeps {
  return {
    paths,
    github: ciGitHub(),
    now: Date.now,
    readText: fileDeps.readText,
    readTail: fileDeps.readTail,
    append: fileDeps.append,
    sleep: (ms, signal) => {
      if (signal?.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const t = setTimeout(done, Math.max(0, ms));
        function done() {
          clearTimeout(t);
          signal?.removeEventListener("abort", done);
          resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
      });
    },
  };
}

/** The hosts a job-log download may reach (for the run command's --allow-net). */
const NET_HOSTS: readonly string[] = ["api.github.com", ...LOG_HOSTS];

if (import.meta.main) {
  const paths = ciPathsFromArgs(Deno.args);
  if (typeof paths === "string") {
    console.error(paths);
    Deno.exit(2);
  }
  if (Deno.args.includes("--print-command")) {
    // The registration line: `{ "command": argv[0], "args": argv.slice(1) }` in an MCP config.
    const selfPath = decodeURIComponent(new URL(import.meta.url).pathname);
    const scriptPath = Deno.build.os === "windows" && /^\/[A-Za-z]:/.test(selfPath)
      ? selfPath.slice(1)
      : selfPath;
    console.log(JSON.stringify(serverCommand(paths, scriptPath)));
    Deno.exit(0);
  }
  await serveStdio(new CiTools(liveDeps(paths)));
}
