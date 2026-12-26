"use client";
// The controls' page side: small buttons that ask the backend, which applies the guardrails and asks
// for confirmation in the OS's own dialog before anything happens. The page never talks to GitHub.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "denext";
import type { AlertRequest } from "../lib/alerts.ts";
import type { ControlResult } from "../lib/control-runner.ts";
import type { DispatchInput } from "../lib/controls.ts";
import { shortRepo } from "../lib/format.ts";
import { type HostState, releaseText, upgradePending } from "../lib/pool-state.ts";

/** A GitHub control as the page asks for it. */
export type ControlRequest =
  | { kind: "cancel-run" | "rerun-failed" | "rerun-all"; repo: string; runId: number }
  | { kind: "rerun-job"; repo: string; runId: number; jobId: number }
  | {
    kind: "dispatch";
    repo: string;
    workflowId: number;
    ref: string;
    inputs: Record<string, string>;
  };

/** A pool control as the page asks for it. */
export type PoolRequest =
  | { kind: "pause"; pool: string; seconds: number }
  | { kind: "resume"; pool: string }
  | { kind: "restart-scheduler" }
  | { kind: "watchdog-pass" };

/** A host control as the page asks for it. */
export type HostRequest =
  | { kind: "drain"; host: string; reason?: string }
  | { kind: "resume"; host: string };

/** A pool's in-flight transition (shown as a badge and disabled button while running). */
export type PoolPendingState = "pausing" | "resuming" | "draining";

/** A host's in-flight transition. */
export type HostPendingState = "draining" | "resuming";

/** A scheduler-wide command currently in flight. */
export type SchedulerPendingState = "watchdog-pass" | "restart-scheduler";

/** Badge and button text for each pool transition state. */
export const POOL_PENDING_TEXT: Readonly<Record<PoolPendingState, string>> = {
  pausing: "Pausing…",
  resuming: "Resuming…",
  draining: "Draining…",
};

/** What control is currently running or awaiting post-success refresh. */
export type ActiveControl =
  | { readonly kind: "control"; readonly request: ControlRequest }
  | { readonly kind: "pool"; readonly pool: string; readonly pending: PoolPendingState }
  | { readonly kind: "scheduler"; readonly pending: SchedulerPendingState }
  | { readonly kind: "host"; readonly host: string; readonly pending: HostPendingState }
  | { readonly kind: "alert"; readonly request: AlertRequest };

/** A completed control's banner message. */
export interface ControlOutcome {
  readonly ok: boolean;
  readonly text: string;
}

/** Explicit lifecycle of the window's serialized control runner. */
export type ControlState =
  | { readonly phase: "idle"; readonly outcome: ControlOutcome | null }
  | { readonly phase: "running"; readonly active: ActiveControl }
  | {
    readonly phase: "refreshing";
    readonly active: ActiveControl;
    readonly pendingOutcome: ControlOutcome;
  };

/** The control handlers the view gets (absent: no controls shown). */
export interface ControlHandlers {
  readonly onControl: (c: ControlRequest) => void;
  /** Present only with the runner scheduler integration on this machine. */
  readonly onPool?: (c: PoolRequest) => void;
  /** Present only when Drain host is offered (the runners API, or the scheduler's drain helper). */
  readonly onHost?: (c: HostRequest) => void;
  /** Which scheduler-wide commands it offers (absent: both). */
  readonly scheduler?: { readonly restart: boolean; readonly watchdog: boolean };
  readonly onDispatch?: () => void;
  /** Whether any control command is currently running or refreshing (disables other controls). */
  readonly busy?: boolean;
  /** The last control's outcome. */
  readonly message?: ControlOutcome | null;
  /** Per-pool transitions currently in flight (pool id → pending state). */
  readonly pendingPools?: Readonly<Record<string, PoolPendingState>>;
  /** Per-host transitions currently in flight (host id → pending state). */
  readonly pendingHosts?: Readonly<Record<string, HostPendingState>>;
  /** Scheduler-wide command currently in flight (`watchdog-pass` / `restart-scheduler`). */
  readonly pendingScheduler?: SchedulerPendingState | null;
}

/** Backend calls driven by {@linkcode useControlState}. */
export interface ControlStateDeps {
  readonly control: (c: ControlRequest) => Promise<ControlResult>;
  readonly poolControl: (c: PoolRequest) => Promise<ControlResult>;
  readonly hostControl: (c: HostRequest) => Promise<ControlResult>;
  readonly alertControl?: (c: AlertRequest) => Promise<ControlResult>;
  /** Called immediately after a control succeeds so pool and snapshot state refresh before clearing pending UI. */
  readonly onAfterSuccess?: () => Promise<void>;
  readonly formatError?: (err: unknown) => string;
}

const defaultError = (err: unknown): string => {
  const e = err as { message?: unknown } | null;
  return typeof e?.message === "string" ? e.message : String(err);
};

/**
 * Shared control runner state for the window: serializes confirmations in a reactive discriminated
 * `ControlState` (`idle | running | refreshing`), exposes `busy` so concurrent clicks are disabled
 * instead of silently dropped, immediately refreshes state on completion, and clears stale banners
 * when a new action starts or the user navigates away.
 */
export function useControlState(deps: ControlStateDeps) {
  const [state, setState] = useState<ControlState>({ phase: "idle", outcome: null });
  const phaseRef = useRef<ControlState["phase"]>("idle");
  const alive = useRef(true);
  const depsRef = useRef(deps);
  depsRef.current = deps;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const clearError = useCallback(() => {
    setState((s) =>
      s.phase === "idle" && s.outcome && !s.outcome.ok ? { phase: "idle", outcome: null } : s
    );
  }, []);

  const clearMessage = useCallback(() => {
    setState((
      s,
    ) => (s.phase === "idle" && s.outcome !== null ? { phase: "idle", outcome: null } : s));
  }, []);

  const run = useCallback(async (
    active: ActiveControl,
    call: () => Promise<ControlResult>,
  ) => {
    if (phaseRef.current !== "idle") return;
    phaseRef.current = "running";
    setState({ phase: "running", active });
    try {
      const r = await call();
      if (!alive.current) return;
      if (r.ok) {
        const outcome: ControlOutcome = { ok: true, text: r.message };
        phaseRef.current = "refreshing";
        setState({ phase: "refreshing", active, pendingOutcome: outcome });
        try {
          await depsRef.current.onAfterSuccess?.();
        } catch {
          // Best-effort refresh; keep the control's own success outcome.
        }
        if (!alive.current) return;
        phaseRef.current = "idle";
        setState({ phase: "idle", outcome });
      } else if (r.cancelled) {
        phaseRef.current = "idle";
        setState({ phase: "idle", outcome: null });
      } else {
        phaseRef.current = "idle";
        setState({ phase: "idle", outcome: { ok: false, text: r.message } });
      }
    } catch (err) {
      if (!alive.current) return;
      const fmt = depsRef.current.formatError ?? defaultError;
      phaseRef.current = "idle";
      setState({ phase: "idle", outcome: { ok: false, text: fmt(err) } });
    }
  }, []);

  const onControl = useCallback((c: ControlRequest) => {
    void run({ kind: "control", request: c }, () => depsRef.current.control(c));
  }, [run]);

  const onPool = useCallback((c: PoolRequest) => {
    if (c.kind === "pause" || c.kind === "resume") {
      const pending: PoolPendingState = c.kind === "pause" ? "pausing" : "resuming";
      void run(
        { kind: "pool", pool: c.pool, pending },
        () => depsRef.current.poolControl(c),
      );
      return;
    }
    void run(
      { kind: "scheduler", pending: c.kind },
      () => depsRef.current.poolControl(c),
    );
  }, [run]);

  const onHost = useCallback((c: HostRequest) => {
    const pending: HostPendingState = c.kind === "drain" ? "draining" : "resuming";
    void run(
      { kind: "host", host: c.host, pending },
      () => depsRef.current.hostControl(c),
    );
  }, [run]);

  const onAlert = useCallback((c: AlertRequest) => {
    const fn = depsRef.current.alertControl;
    if (!fn) return;
    void run({ kind: "alert", request: c }, () => fn(c));
  }, [run]);

  const active = state.phase === "idle" ? null : state.active;
  const pendingPools: Readonly<Record<string, PoolPendingState>> = active?.kind === "pool"
    ? { [active.pool]: active.pending }
    : {};
  const pendingHosts: Readonly<Record<string, HostPendingState>> = active?.kind === "host"
    ? { [active.host]: active.pending }
    : {};
  const pendingScheduler: SchedulerPendingState | null = active?.kind === "scheduler"
    ? active.pending
    : null;

  return {
    state,
    busy: state.phase !== "idle",
    message: state.phase === "idle" ? state.outcome : null,
    pendingPools,
    pendingHosts,
    pendingScheduler,
    clearError,
    clearMessage,
    onControl,
    onPool,
    onHost,
    onAlert,
  };
}

/** A run's buttons. */
export function RunControls(
  { repo, runId, c }: { repo: string; runId: number; c: ControlHandlers },
) {
  const busy = c.busy === true;
  return (
    <span class="ctl-group">
      <button
        type="button"
        class="ctl"
        disabled={busy}
        title="Re-run the failed jobs"
        onClick={() => c.onControl({ kind: "rerun-failed", repo, runId })}
      >
        Re-run failed
      </button>
      <button
        type="button"
        class="ctl"
        disabled={busy}
        title="Re-run every job"
        onClick={() => c.onControl({ kind: "rerun-all", repo, runId })}
      >
        Re-run all
      </button>
      <button
        type="button"
        class="ctl ctl-danger"
        disabled={busy}
        title="Cancel the run (refused on a default branch)"
        onClick={() => c.onControl({ kind: "cancel-run", repo, runId })}
      >
        Cancel
      </button>
    </span>
  );
}

/** A pool card's buttons (the runner scheduler integration only). */
export function PoolControls(
  { pool, paused, pending, disabled, onPool }: {
    pool: string;
    paused: boolean;
    pending?: PoolPendingState | null;
    /** Another control is in flight: disable without showing this pool's transitioning text. */
    disabled?: boolean;
    onPool: (c: PoolRequest) => void;
  },
) {
  const [seconds, setSeconds] = useState(180);
  const busy = pending != null;
  const off = busy || disabled === true;
  // While pausing or resuming, keep the button branch matching the in-flight transition so a
  // mid-flight background snapshot flip never shows "Pausing…" on a Resume button (or vice versa).
  const showResume = pending === "resuming" ? true : pending === "pausing" ? false : paused;
  return showResume
    ? (
      <span class="ctl-group">
        <button
          type="button"
          class="ctl"
          disabled={off}
          aria-busy={busy || undefined}
          onClick={() => onPool({ kind: "resume", pool })}
        >
          {pending ? POOL_PENDING_TEXT[pending] : "Resume"}
        </button>
      </span>
    )
    : (
      <span class="ctl-group ctl-pool">
        <button
          type="button"
          class="ctl"
          disabled={off}
          aria-busy={busy || undefined}
          title="Pause launches (the script's own expiry still applies)"
          onClick={() => onPool({ kind: "pause", pool, seconds })}
        >
          {pending ? POOL_PENDING_TEXT[pending] : "Pause"}
        </button>
        <span class="ctl-seg" role="group" aria-label="Pause for">
          {[60, 120, 180].map((s) => (
            <button
              key={s}
              type="button"
              class={`ctl ctl-dur${seconds === s ? " is-on" : ""}`}
              aria-pressed={seconds === s}
              disabled={off}
              title={`Pause for ${s} seconds`}
              onClick={() => setSeconds(s)}
            >
              {s / 60}m
            </button>
          ))}
        </span>
      </span>
    );
}

/** A host's badges: draining (with its reason), its release (12 characters), upgrade pending. */
export function HostBadges({ host }: { host: HostState }) {
  const d = host.draining;
  const why = d ? [d.reason, d.actor ? `by ${d.actor}` : ""].filter(Boolean).join(", ") : "";
  return (
    <span class="host-badges">
      {d
        ? (
          <span class="chip chip-paused" title={why || "draining"}>
            {d.reason ? `draining: ${d.reason}` : "draining"}
          </span>
        )
        : null}
      {host.release
        ? (
          <span class="chip chip-pool" title={`release ${host.release}`}>
            {releaseText(host.release)}
          </span>
        )
        : null}
      {upgradePending(host)
        ? (
          <span class="chip chip-busy" title={`wanted: release ${host.releaseWanted}`}>
            upgrade pending
          </span>
        )
        : null}
    </span>
  );
}

/** A host's buttons: Drain host with an optional reason, or Resume host while it drains. */
export function HostControls(
  { host, draining, pending, disabled, onHost }: {
    host: string;
    draining: boolean;
    pending?: HostPendingState | null;
    /** Another control is in flight: disable without showing this host's transitioning text. */
    disabled?: boolean;
    onHost: (c: HostRequest) => void;
  },
) {
  const [reason, setReason] = useState("");
  useEffect(() => {
    setReason("");
  }, [draining]);
  const busy = pending != null;
  const off = busy || disabled === true;
  const showResume = pending === "resuming" ? true : pending === "draining" ? false : draining;
  return showResume
    ? (
      <span class="ctl-group">
        <button
          type="button"
          class="ctl"
          disabled={off}
          aria-busy={busy || undefined}
          title={`Launch jobs on ${host}'s pools again`}
          onClick={() => onHost({ kind: "resume", host })}
        >
          {pending === "resuming" ? "Resuming host…" : "Resume host"}
        </button>
      </span>
    )
    : (
      <span class="ctl-group">
        <input
          type="text"
          class="ctl ctl-reason"
          placeholder="reason (optional)"
          aria-label={`Why drain ${host}`}
          maxLength={300}
          disabled={off}
          value={reason}
          onInput={(e) => setReason((e.target as HTMLInputElement).value)}
        />
        <button
          type="button"
          class="ctl ctl-danger"
          disabled={off}
          aria-busy={busy || undefined}
          title={`Running jobs finish; nothing new launches on ${host}'s pools until you resume it`}
          onClick={() =>
            onHost({ kind: "drain", host, ...(reason.trim() ? { reason: reason.trim() } : {}) })}
        >
          {pending === "draining" ? "Draining host…" : "Drain host"}
        </button>
      </span>
    );
}

/** A workflow offered by the dispatch form. */
export interface DispatchWorkflow {
  readonly id: number;
  readonly name: string;
  readonly inputs: readonly DispatchInput[];
}

/** Explicit state machine for {@linkcode DispatchPanel}'s repo / workflow selection. */
export type DispatchState =
  | { readonly status: "idle" }
  | { readonly status: "loading-workflows"; readonly repo: string; readonly reqId: number }
  | { readonly status: "error"; readonly repo: string; readonly error: string }
  | {
    readonly status: "ready";
    readonly repo: string;
    readonly workflows: readonly DispatchWorkflow[];
    readonly workflowId: number;
    readonly values: Readonly<Record<string, string>>;
  };

/** What the dispatch form needs. */
export interface DispatchApi {
  readonly repos: readonly string[];
  readonly workflows: (repo: string) => Promise<readonly DispatchWorkflow[]>;
  readonly submit: (c: Extract<ControlRequest, { kind: "dispatch" }>) => void;
  readonly close: () => void;
  readonly busy?: boolean;
}

/** The dispatch form: repo → workflow (only those with workflow_dispatch) → ref → its inputs. */
export function DispatchPanel({ api }: { api: DispatchApi }) {
  const [state, setState] = useState<DispatchState>({ status: "idle" });
  const [ref, setRef] = useState("");
  const reqSeq = useRef(0);
  const alive = useRef(true);
  const repoSelect = useRef<HTMLSelectElement | null>(null);
  const wfSelect = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const repo = state.status === "idle" ? "" : state.repo;
  const workflows = state.status === "ready" ? state.workflows : [];
  const wfId = state.status === "ready" ? state.workflowId : 0;
  const values = state.status === "ready" ? state.values : {};
  const loading = state.status === "loading-workflows";
  const wf = workflows.find((w) => w.id === wfId);

  // Keep DOM `<select>` values synchronized without passing `value` prop (denext/testing compat).
  useLayoutEffect(() => {
    if (repoSelect.current) repoSelect.current.value = repo;
    if (wfSelect.current) wfSelect.current.value = String(wfId);
  }, [repo, wfId, workflows]);

  const pickRepo = async (r: string) => {
    const reqId = ++reqSeq.current;
    if (!r) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "loading-workflows", repo: r, reqId });
    try {
      const list = await api.workflows(r);
      if (!alive.current || reqSeq.current !== reqId) return;
      setState({ status: "ready", repo: r, workflows: list, workflowId: 0, values: {} });
    } catch (err) {
      if (!alive.current || reqSeq.current !== reqId) return;
      setState({ status: "error", repo: r, error: defaultError(err) });
    }
  };

  const setInputValue = (name: string, value: string) => {
    setState((cur) =>
      cur.status === "ready" ? { ...cur, values: { ...cur.values, [name]: value } } : cur
    );
  };

  const missingRequired = wf
    ? wf.inputs.some((i) => i.required && !((values[i.name] ?? "").trim() || i.default))
    : false;
  const canSubmit = state.status === "ready" && Boolean(wf) && ref.trim() !== "" &&
    !missingRequired && api.busy !== true;

  return (
    <section class="dispatch" aria-label="Dispatch a workflow">
      <header class="dispatch-head">
        <h2 class="lane-title">Dispatch a workflow</h2>
        <button type="button" class="ctl" onClick={api.close}>Close</button>
      </header>
      <form
        class="dispatch-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSubmit || !wf) return;
          api.submit({
            kind: "dispatch",
            repo,
            workflowId: wf.id,
            ref: ref.trim(),
            inputs: { ...values },
          });
        }}
      >
        <label class="field">
          <span>Repository</span>
          <select
            ref={repoSelect}
            aria-label="Repository"
            onChange={(e) => void pickRepo((e.target as HTMLSelectElement).value)}
          >
            <option value="" selected={repo === ""}>Choose…</option>
            {api.repos.map((r) => (
              <option key={r} value={r} selected={repo === r}>{shortRepo(r)}</option>
            ))}
          </select>
        </label>
        <label class="field">
          <span>Workflow</span>
          <select
            ref={wfSelect}
            aria-label="Workflow"
            disabled={loading || workflows.length === 0}
            onChange={(e) => {
              const id = Number((e.target as HTMLSelectElement).value);
              setState((cur) =>
                cur.status === "ready" ? { ...cur, workflowId: id, values: {} } : cur
              );
            }}
          >
            <option value="0" selected={wfId === 0}>
              {loading ? "Loading…" : "Choose…"}
            </option>
            {workflows.map((w) => (
              <option key={w.id} value={String(w.id)} selected={wfId === w.id}>{w.name}</option>
            ))}
          </select>
        </label>
        <label class="field">
          <span>Ref</span>
          <input
            type="text"
            placeholder="branch or tag"
            value={ref}
            onInput={(e) => setRef((e.target as HTMLInputElement).value)}
          />
        </label>
        {wf?.inputs.map((i) => {
          const val = values[i.name] ?? "";
          return (
            <label class="field" key={`${wf.id}:${i.name}`} title={i.description}>
              <span>
                {i.name}
                {i.required ? " *" : ""}
              </span>
              {i.type === "choice"
                ? (
                  <select
                    onChange={(e) => setInputValue(i.name, (e.target as HTMLSelectElement).value)}
                  >
                    <option value="" selected={val === ""}>
                      {i.default ? `default: ${i.default}` : "Choose…"}
                    </option>
                    {i.options.map((o) => (
                      <option key={o} value={o} selected={val === o}>{o}</option>
                    ))}
                  </select>
                )
                : i.type === "boolean"
                ? (
                  <select
                    onChange={(e) => setInputValue(i.name, (e.target as HTMLSelectElement).value)}
                  >
                    <option value="" selected={val === ""}>
                      {`default: ${i.default || "false"}`}
                    </option>
                    <option value="true" selected={val === "true"}>true</option>
                    <option value="false" selected={val === "false"}>false</option>
                  </select>
                )
                : (
                  <input
                    type="text"
                    placeholder={i.default}
                    required={i.required || undefined}
                    value={val}
                    onInput={(e) => setInputValue(i.name, (e.target as HTMLInputElement).value)}
                  />
                )}
            </label>
          );
        })}
        <button type="submit" class="btn btn-primary" disabled={!canSubmit}>
          Dispatch…
        </button>
      </form>
      {state.status === "error"
        ? (
          <p class="banner banner-warn" role="alert">
            Could not load workflows for {shortRepo(state.repo)}: {state.error}{" "}
            <button type="button" class="ctl" onClick={() => void pickRepo(state.repo)}>
              Retry
            </button>
          </p>
        )
        : null}
      <p class="muted small">
        Fleet asks you to confirm in a system dialog. A commit that already has a run of this
        workflow is refused.
      </p>
    </section>
  );
}
