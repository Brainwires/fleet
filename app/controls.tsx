"use client";
// The controls' page side: small buttons that ask the backend, which applies the guardrails and asks
// for confirmation in the OS's own dialog before anything happens. The page never talks to GitHub.

import { useCallback, useRef, useState } from "denext";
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
export type PoolPendingState = "pausing" | "resuming" | "draining" | "transitioning";

/** A host's in-flight transition. */
export type HostPendingState = "draining" | "resuming";

/** A scheduler-wide command currently in flight. */
export type SchedulerPendingState = "watchdog-pass" | "restart-scheduler";

/** Badge and button text for each pool transition state. */
export const POOL_PENDING_TEXT: Readonly<Record<PoolPendingState, string>> = {
  pausing: "Pausing…",
  resuming: "Resuming…",
  draining: "Draining…",
  transitioning: "Transitioning…",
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
  /** The last control's outcome. */
  readonly message?: { readonly ok: boolean; readonly text: string } | null;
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
 * Shared control runner state for the window: serializes confirmations, tracks per-pool, per-host
 * and scheduler-wide transitioning badges while commands are in flight, immediately refreshes state
 * on completion, and clears stale error banners when a new action starts or succeeds.
 */
export function useControlState(deps: ControlStateDeps) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pendingPools, setPendingPools] = useState<Record<string, PoolPendingState>>({});
  const [pendingHosts, setPendingHosts] = useState<Record<string, HostPendingState>>({});
  const [pendingScheduler, setPendingScheduler] = useState<SchedulerPendingState | null>(null);
  const busy = useRef(false);
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const clearError = useCallback(() => {
    setMessage((m) => (m && !m.ok ? null : m));
  }, []);

  const run = useCallback(async (
    call: () => Promise<ControlResult>,
    before?: () => void,
    after?: () => void,
  ) => {
    if (busy.current) return;
    busy.current = true;
    setMessage((m) => (m && !m.ok ? null : m));
    before?.();
    try {
      const r = await call();
      if (r.ok) {
        try {
          await depsRef.current.onAfterSuccess?.();
        } catch {
          // Best-effort refresh; keep the control's own success outcome.
        }
        setMessage({ ok: true, text: r.message });
      } else if (!r.cancelled) {
        setMessage({ ok: false, text: r.message });
      }
    } catch (err) {
      const fmt = depsRef.current.formatError ?? defaultError;
      setMessage({ ok: false, text: fmt(err) });
    } finally {
      after?.();
      busy.current = false;
    }
  }, []);

  const onControl = useCallback((c: ControlRequest) => {
    void run(() => depsRef.current.control(c));
  }, [run]);

  const onPool = useCallback((c: PoolRequest) => {
    if (c.kind === "pause" || c.kind === "resume") {
      const pool = c.pool;
      const state: PoolPendingState = c.kind === "pause" ? "pausing" : "resuming";
      void run(
        () => depsRef.current.poolControl(c),
        () => setPendingPools((prev) => ({ ...prev, [pool]: state })),
        () =>
          setPendingPools((prev) => {
            if (!(pool in prev)) return prev;
            const next = { ...prev };
            delete next[pool];
            return next;
          }),
      );
      return;
    }
    const kind: SchedulerPendingState = c.kind;
    void run(
      () => depsRef.current.poolControl(c),
      () => setPendingScheduler(kind),
      () => setPendingScheduler((cur) => (cur === kind ? null : cur)),
    );
  }, [run]);

  const onHost = useCallback((c: HostRequest) => {
    const host = c.host;
    const state: HostPendingState = c.kind === "drain" ? "draining" : "resuming";
    void run(
      () => depsRef.current.hostControl(c),
      () => setPendingHosts((prev) => ({ ...prev, [host]: state })),
      () =>
        setPendingHosts((prev) => {
          if (!(host in prev)) return prev;
          const next = { ...prev };
          delete next[host];
          return next;
        }),
    );
  }, [run]);

  const onAlert = useCallback((c: AlertRequest) => {
    const fn = depsRef.current.alertControl;
    if (!fn) return;
    void run(() => fn(c));
  }, [run]);

  return {
    message,
    pendingPools,
    pendingHosts,
    pendingScheduler,
    clearError,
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
  return (
    <span class="ctl-group">
      <button
        type="button"
        class="ctl"
        title="Re-run the failed jobs"
        onClick={() => c.onControl({ kind: "rerun-failed", repo, runId })}
      >
        Re-run failed
      </button>
      <button
        type="button"
        class="ctl"
        title="Re-run every job"
        onClick={() => c.onControl({ kind: "rerun-all", repo, runId })}
      >
        Re-run all
      </button>
      <button
        type="button"
        class="ctl ctl-danger"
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
  { pool, paused, pending, onPool }: {
    pool: string;
    paused: boolean;
    pending?: PoolPendingState | null;
    onPool: (c: PoolRequest) => void;
  },
) {
  const [seconds, setSeconds] = useState(180);
  const busy = pending != null;
  return paused
    ? (
      <span class="ctl-group">
        <button
          type="button"
          class="ctl"
          disabled={busy}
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
          disabled={busy}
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
              disabled={busy}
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
  { host, draining, pending, onHost }: {
    host: string;
    draining: boolean;
    pending?: HostPendingState | null;
    onHost: (c: HostRequest) => void;
  },
) {
  const [reason, setReason] = useState("");
  const busy = pending != null;
  return draining
    ? (
      <span class="ctl-group">
        <button
          type="button"
          class="ctl"
          disabled={busy}
          aria-busy={busy || undefined}
          title={`Launch jobs on ${host}'s pools again`}
          onClick={() => onHost({ kind: "resume", host })}
        >
          {pending === "resuming" ? "Resuming host…" : busy ? "Transitioning…" : "Resume host"}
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
          disabled={busy}
          value={reason}
          onInput={(e) => setReason((e.target as HTMLInputElement).value)}
        />
        <button
          type="button"
          class="ctl ctl-danger"
          disabled={busy}
          aria-busy={busy || undefined}
          title={`Running jobs finish; nothing new launches on ${host}'s pools until you resume it`}
          onClick={() =>
            onHost({ kind: "drain", host, ...(reason.trim() ? { reason: reason.trim() } : {}) })}
        >
          {pending === "draining" ? "Draining host…" : busy ? "Transitioning…" : "Drain host"}
        </button>
      </span>
    );
}

/** What the dispatch form needs. */
export interface DispatchApi {
  readonly repos: readonly string[];
  readonly workflows: (repo: string) => Promise<
    readonly { id: number; name: string; inputs: readonly DispatchInput[] }[]
  >;
  readonly submit: (c: Extract<ControlRequest, { kind: "dispatch" }>) => void;
  readonly close: () => void;
}

/** The dispatch form: repo → workflow (only those with workflow_dispatch) → ref → its inputs. */
export function DispatchPanel({ api }: { api: DispatchApi }) {
  const [repo, setRepo] = useState("");
  const [workflows, setWorkflows] = useState<
    readonly { id: number; name: string; inputs: readonly DispatchInput[] }[]
  >([]);
  const [wfId, setWfId] = useState(0);
  const [ref, setRef] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const wf = workflows.find((w) => w.id === wfId);
  const pickRepo = async (r: string) => {
    setRepo(r);
    setWfId(0);
    setWorkflows([]);
    if (!r) return;
    setLoading(true);
    try {
      setWorkflows(await api.workflows(r));
    } finally {
      setLoading(false);
    }
  };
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
          if (!wf || !ref.trim()) return;
          api.submit({
            kind: "dispatch",
            repo,
            workflowId: wf.id,
            ref: ref.trim(),
            inputs: values,
          });
        }}
      >
        <label class="field">
          <span>Repository</span>
          <select onChange={(e) => void pickRepo((e.target as HTMLSelectElement).value)}>
            <option value="">Choose…</option>
            {api.repos.map((r) => <option key={r} value={r}>{shortRepo(r)}</option>)}
          </select>
        </label>
        <label class="field">
          <span>Workflow</span>
          <select
            disabled={!workflows.length}
            onChange={(e) => {
              setWfId(Number((e.target as HTMLSelectElement).value));
              setValues({});
            }}
          >
            <option value="0">{loading ? "Loading…" : "Choose…"}</option>
            {workflows.map((w) => <option key={w.id} value={String(w.id)}>{w.name}</option>)}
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
        {wf?.inputs.map((i) => (
          <label class="field" key={i.name} title={i.description}>
            <span>
              {i.name}
              {i.required ? " *" : ""}
            </span>
            {i.type === "choice"
              ? (
                <select
                  onChange={(e) =>
                    setValues({ ...values, [i.name]: (e.target as HTMLSelectElement).value })}
                >
                  <option value="">{i.default ? `default: ${i.default}` : "Choose…"}</option>
                  {i.options.map((o) => <option key={o} value={o}>{o}</option>)}
                </select>
              )
              : i.type === "boolean"
              ? (
                <select
                  onChange={(e) =>
                    setValues({ ...values, [i.name]: (e.target as HTMLSelectElement).value })}
                >
                  <option value="">{`default: ${i.default || "false"}`}</option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              )
              : (
                <input
                  type="text"
                  placeholder={i.default}
                  value={values[i.name] ?? ""}
                  onInput={(e) =>
                    setValues({ ...values, [i.name]: (e.target as HTMLInputElement).value })}
                />
              )}
          </label>
        ))}
        <button type="submit" class="btn btn-primary" disabled={!wf || !ref.trim()}>
          Dispatch…
        </button>
      </form>
      <p class="muted small">
        Fleet asks you to confirm in a system dialog. A commit that already has a run of this
        workflow is refused.
      </p>
    </section>
  );
}
