// Which quits quit Fleet. Fleet is a tray app: a quit it didn't ask for — the Dock's Quit, Cmd+Q
// through the host's app menu, `osascript -e 'quit app "Fleet"'` — closes Fleet's window and leaves
// it in the tray (accessory, no Dock icon) instead of ending the process. Only Fleet's own quits go
// through: the tray's "Quit Fleet", and closing the window when there is no tray to come back to.
// The OS's session end (logout, restart, shut down) always goes through.
//
// It is a `DesktopRuntime.onBeforeQuit` guard (denext asks it before any page, for every quit, the
// session end included: a `false` there would ask the OS to stop the logout). The guard itself is
// given no reason, so desktop.ts also listens to the runtime's `beforequit` (added before
// runDesktop, so it runs first) and hands each event's `reason` to `noteQuitEvent`; the guard reads
// it after a microtask, so it is there even if that listener ran second in the same dispatch.
// `DesktopRuntime.quit()` already skips desktop.ts's own guards; the intended-quit flag also covers
// a runtime without it (`Deno.desktop.quit()`).
//
// No Deno or DOM APIs: the tests drive it with fakes.

/** Default safety window after which an uncompleted intended quit reverts to guarding. */
export const INTENDED_QUIT_TIMEOUT_MS = 5_000;

/** What the guard needs from the app. */
export interface QuitGuardDeps {
  /** Close Fleet's window (the app drops back to accessory once it closed). */
  closeWindows(): void;
  /** Whether a tray is there to come back to (without one, every quit goes through). */
  hasTray(): boolean;
  /**
   * Run `fn` on a later task (`setTimeout(fn, 0)`): a window closed in the same task as the
   * `beforequit` would count as closed by the quit.
   */
  later(fn: () => void): void;
  /** Optional clock (for intended-quit expiry checks; default `Date.now`). */
  now?(): number;
  /** Optional timer pair so a vetoed intended quit auto-resets even without `endIntendedQuit`. */
  setTimeout?(fn: () => void, ms: number): number;
  clearTimeout?(id: number): void;
  /** How long an intended quit remains armed before reverting (default {@linkcode INTENDED_QUIT_TIMEOUT_MS}). */
  intendedTimeoutMs?: number;
}

/** What one quit request turned into. */
export type QuitDecision = "quit" | "close-to-tray";

/** Explicit quit-guard state: either guarding external quits, or an intended quit is armed. */
export type QuitGuardState =
  | { readonly mode: "guarding"; readonly reason: unknown }
  | {
    readonly mode: "intended";
    readonly token: number;
    readonly startedAt: number;
    readonly reason: unknown;
    readonly timer: number | null;
  };

/** The quit guard. */
export interface QuitGuard {
  /** A `beforequit` event's `reason` (`"session-end"` for logout / restart / shut down). */
  noteQuitEvent(reason: unknown): void;
  /**
   * Fleet itself is quitting now (the tray's Quit): the next quit goes through. Returns a token
   * that scopes {@linkcode endIntendedQuit} to this attempt.
   */
  beginIntendedQuit(): number;
  /**
   * Fleet's own quit didn't happen (refused or held elsewhere): back to guarding. When `token` is
   * given, an older attempt's veto never cancels a newer intended quit.
   */
  endIntendedQuit(token?: number): void;
  /** The `onBeforeQuit` guard: `true` lets the quit go on. */
  guard(): Promise<boolean>;
  /** What the guard decided last (`null` before any quit). */
  readonly last: QuitDecision | null;
  /** Current guard mode (for diagnostics and tests). */
  readonly mode: QuitGuardState["mode"];
}

/** Create the quit guard. */
export function createQuitGuard(deps: QuitGuardDeps): QuitGuard {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.intendedTimeoutMs ?? INTENDED_QUIT_TIMEOUT_MS;
  let state: QuitGuardState = { mode: "guarding", reason: undefined };
  let nextToken = 1;
  let last: QuitDecision | null = null;

  const clearTimer = (s: QuitGuardState) => {
    if (s.mode === "intended" && s.timer !== null) deps.clearTimeout?.(s.timer);
  };

  const resetToGuarding = (reason: unknown = undefined) => {
    clearTimer(state);
    state = { mode: "guarding", reason };
  };

  const decide = (): QuitDecision => {
    if (state.mode === "intended") {
      if (now() - state.startedAt < timeoutMs) return "quit";
      // Expired safety window: the intended quit was vetoed without endIntendedQuit().
      resetToGuarding(state.reason);
    }
    if (state.reason === "session-end" || !deps.hasTray()) return "quit";
    return "close-to-tray";
  };

  return {
    noteQuitEvent(r) {
      state = { ...state, reason: r };
    },
    beginIntendedQuit() {
      clearTimer(state);
      const token = nextToken++;
      const timer = deps.setTimeout
        ? deps.setTimeout(() => {
          if (state.mode === "intended" && state.token === token) {
            state = { mode: "guarding", reason: undefined };
          }
        }, timeoutMs)
        : null;
      state = {
        mode: "intended",
        token,
        startedAt: now(),
        reason: state.reason,
        timer,
      };
      return token;
    },
    endIntendedQuit(token) {
      if (state.mode !== "intended") return;
      if (token !== undefined && state.token !== token) return;
      resetToGuarding(undefined);
    },
    async guard() {
      // The `beforequit` listener may run after denext's in the same dispatch: its reason first.
      await Promise.resolve();
      const d = decide();
      state = { ...state, reason: undefined };
      last = d;
      if (d === "quit") return true;
      deps.later(() => deps.closeWindows());
      return false;
    },
    get last() {
      return last;
    },
    get mode() {
      return state.mode;
    },
  };
}
