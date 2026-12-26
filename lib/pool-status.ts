// A pool's badge: one state from the watchdog's health and the runner scheduler's start state
// (lib/pool-state.ts), so every surface (summary bar, pool cards, the detail page, the MCP answers)
// says the same thing. Red is kept for real failures:
//   paused    — paused by hand (pause-pool.sh), whatever else is said: amber "Paused";
//   unhealthy — the watchdog reports a failure (registration failing, not clean) or the scheduler
//               says the host is down (unreachable): red;
//   blocked   — a free slot, but a gate holds the launch (RAM, disk, a VM limit): amber, with why;
//               also when the watchdog calls a healthy pool degraded (jobs wait past their spill
//               threshold behind such a gate), with the watchdog's reason;
//   busy      — every slot busy with jobs queued (the scheduler's "degraded"): informational blue;
//   ok        — healthy.
// The watchdog reports a paused pool as not healthy ("paused by pause-pool.sh (288 s left)"): that
// is a pause, never a failure. Pure.

import type { PoolState } from "./model.ts";
import { drainText, type HostState, type PoolDrain } from "./pool-state.ts";

/** The watchdog's word on a pool (lib/health.ts `PoolHealth`, or the agents' shape). */
export interface HealthWord {
  readonly ok: boolean;
  readonly paused: boolean;
  readonly reason: string;
  /** Healthy, but jobs wait past their spill threshold behind a gate (absent: false). */
  readonly degraded?: boolean;
}

/** The scheduler's word on a pool (lib/pool-state.ts `PoolStart`, or the agents' shape). */
export interface StartWord {
  readonly state: string;
  readonly reason: string;
  readonly code?: string;
  readonly draining?: PoolDrain | null;
  readonly hostState?: HostState | null;
}

/**
 * Rich discriminated operational state of a pool, unifying watchdog health, scheduler start state,
 * and pool/host drain into a single non-contradictory model before projecting to {@linkcode PoolState}.
 */
export type PoolOperationalState =
  | { readonly kind: "unknown" }
  | { readonly kind: "paused"; readonly reason: string }
  | { readonly kind: "unhealthy"; readonly reason: string }
  | { readonly kind: "draining"; readonly by: "host" | "pool"; readonly reason: string }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "busy"; readonly reason: string }
  | { readonly kind: "healthy" };

/** The badge's text per state ("Paused" capitalised: it stands out without being red). */
export const POOL_STATE_TEXT: Readonly<Record<PoolState, string>> = {
  ok: "ok",
  paused: "Paused",
  busy: "busy",
  blocked: "blocked",
  unhealthy: "unhealthy",
  unknown: "no health",
};

/**
 * Whether the watchdog's word is a pause: its structured `paused` flag first, falling back to the
 * legacy `"paused …"` reason string only when `ok` is false (older watchdogs without the flag).
 */
export function healthIsPaused(h: HealthWord | null | undefined): boolean {
  if (!h) return false;
  if (h.paused) return true;
  return !h.ok && /^paused\b/i.test(h.reason.trim());
}

/** Resolve the single discriminated operational state of a pool. */
export function poolOperationalState(
  h: HealthWord | null | undefined,
  start: StartWord | null | undefined,
): PoolOperationalState {
  if (!h) return { kind: "unknown" };
  const st = start ?? null;
  if (st?.state === "paused") return { kind: "paused", reason: st.reason || h.reason };
  if (healthIsPaused(h)) return { kind: "paused", reason: h.reason };
  if (!h.ok) return { kind: "unhealthy", reason: h.reason };
  if (st?.state === "down") return { kind: "unhealthy", reason: st.reason };
  // Draining (pool or host drain): takes precedence over ok/busy/blocked so a draining pool never
  // reads as healthy even when no jobs are queued yet.
  if (st && (st.draining != null || st.hostState?.draining != null || st.code === "draining")) {
    const by: "host" | "pool" = st.draining?.by ??
      (st.hostState?.draining != null ? "host" : "pool");
    const why = st.reason ||
      drainText({
        state: "blocked",
        code: "draining",
        reason: st.reason,
        detail: null,
        stateSince: null,
        reasonSince: null,
        slots: null,
        busy: null,
        free: null,
        queued: 0,
        blockedJobs: [],
        slotStates: [],
        draining: st.draining ??
          (by === "host" && st.hostState?.draining
            ? { by: "host", since: st.hostState.draining.since }
            : { by, since: 0 }),
        hostState: st.hostState ?? null,
      }) || "draining";
    return { kind: "draining", by, reason: why };
  }
  if (h.degraded) {
    const why = [st?.state === "blocked" ? st.reason : "", h.reason].filter(Boolean);
    return { kind: "blocked", reason: why.join("; ") };
  }
  switch (st?.state) {
    case "blocked":
      return { kind: "blocked", reason: st.reason };
    case "degraded":
      return { kind: "busy", reason: st.reason };
    default:
      return { kind: "healthy" };
  }
}

/**
 * The pool's badge state and the reason shown beside it, from the watchdog's health (`null`: none
 * fresh) and the scheduler's start state (`null`: none current). Without health: `unknown`.
 */
export function poolStatus(
  h: HealthWord | null | undefined,
  start: StartWord | null | undefined,
): { readonly state: PoolState; readonly reason: string } {
  const op = poolOperationalState(h, start);
  switch (op.kind) {
    case "unknown":
      return { state: "unknown", reason: "" };
    case "paused":
      return { state: "paused", reason: op.reason };
    case "unhealthy":
      return { state: "unhealthy", reason: op.reason };
    case "draining":
      return { state: "blocked", reason: op.reason };
    case "blocked":
      return { state: "blocked", reason: op.reason };
    case "busy":
      return { state: "busy", reason: op.reason };
    case "healthy":
      return { state: "ok", reason: "" };
  }
}
