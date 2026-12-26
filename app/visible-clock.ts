// The page's 1 s clock for the ticking times, running only while the window shows: a hidden (or
// closed-to-tray) window neither wakes every second nor re-renders. The timers and the visibility
// test are injected, so the tests drive it without a DOM.

/** Explicit lifecycle of a {@linkcode VisibleClock}. */
export type ClockState =
  | { readonly phase: "stopped" }
  | { readonly phase: "running"; readonly id: number }
  | { readonly phase: "disposed" };

/** What the clock needs. */
export interface ClockDeps {
  readonly visible: () => boolean;
  readonly now?: () => number;
  readonly setInterval?: (fn: () => void, ms: number) => number;
  readonly clearInterval?: (id: number) => void;
}

/** The clock: call `update()` on every visibility change, `stop()` on unmount. */
export interface VisibleClock {
  /** Start or stop ticking for the current visibility (a start ticks once at once). */
  update(): void;
  /** Permanently dispose the clock (subsequent `update()` calls are no-ops). */
  stop(): void;
  /** Whether it is ticking (tests). */
  readonly running: boolean;
  /** Current lifecycle phase (`stopped` | `running` | `disposed`). */
  readonly phase: ClockState["phase"];
}

/** A clock that calls `onTick(now)` every second while `deps.visible()`. */
export function visibleClock(onTick: (now: number) => void, deps: ClockDeps): VisibleClock {
  const now = deps.now ?? Date.now;
  const setI = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms) as unknown as number);
  const clearI = deps.clearInterval ?? ((id) => clearInterval(id));
  let state: ClockState = { phase: "stopped" };

  const sync = (on: boolean) => {
    if (state.phase === "disposed") return;
    if (on && state.phase === "stopped") {
      onTick(now());
      const id = setI(() => {
        if (state.phase === "running") onTick(now());
      }, 1000);
      state = { phase: "running", id };
    } else if (!on && state.phase === "running") {
      clearI(state.id);
      state = { phase: "stopped" };
    }
  };

  sync(deps.visible());
  return {
    update: () => sync(deps.visible()),
    stop: () => {
      if (state.phase === "running") clearI(state.id);
      state = { phase: "disposed" };
    },
    get running() {
      return state.phase === "running";
    },
    get phase() {
      return state.phase;
    },
  };
}
