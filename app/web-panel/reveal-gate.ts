// When the panel's web view may show: never before the page a link asked for has loaded, so a click
// never shows a blank view, about:blank or the previous link's page. Until then the view stays hidden
// and the panel shows its own loading state (github-panel.tsx).
//
// A load for the link starts ("loading"), then reaches "interactive" (painted, the DOM parsed) or
// "complete"; that opens the gate. A new view requests its first page at creation and its "loading"
// event may come before Fleet listens, so a new view waits for the commit alone. A reused view
// waits for its new load to start first, so a late "complete" of the page it was on doesn't count.
// A fallback timer opens the gate if no load event comes (a same-document link fires none).

/** Explicit lifecycle of the reveal gate. */
export type GateState =
  | { readonly phase: "idle" }
  | { readonly phase: "waiting-start" }
  | { readonly phase: "waiting-commit" }
  | { readonly phase: "failed" }
  | { readonly phase: "open" };

/** Why the gate revealed the view. */
export type RevealReason = "load" | "fallback";

export interface RevealGateDeps {
  /** The gate opened: show the view. */
  onReveal(reason: RevealReason): void;
  /** How long to wait at most before showing the view anyway (0: never). */
  fallbackMs: number;
}

export class RevealGate {
  #deps: RevealGateDeps;
  #state: GateState = { phase: "idle" };
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: RevealGateDeps) {
    this.#deps = deps;
  }

  /** The gate's current phase. */
  get phase(): GateState["phase"] {
    return this.#state.phase;
  }

  /** The view may show. */
  get open(): boolean {
    return this.#state.phase === "open";
  }

  /** The view is hidden and waiting for its page. */
  get waiting(): boolean {
    return this.#state.phase === "waiting-start" || this.#state.phase === "waiting-commit";
  }

  /** Close the gate until the next load: `fresh` for a new view (its load already started). */
  close(fresh: boolean): void {
    this.#state = { phase: fresh ? "waiting-commit" : "waiting-start" };
    this.#arm();
  }

  /** A main-frame load event. Returns whether it opened the gate. */
  load(state: "loading" | "interactive" | "complete" | "failed"): boolean {
    if (!this.waiting) return false;
    if (state === "loading") {
      this.#state = { phase: "waiting-commit" };
      return false;
    }
    if (state === "failed") {
      this.fail();
      return false;
    }
    if (this.#state.phase !== "waiting-commit") return false;
    this.#reveal("load");
    return true;
  }

  /** Mark the pending reveal as failed: stays hidden with no fallback timer armed. */
  fail(): void {
    this.#disarm();
    if (this.#state.phase !== "idle") {
      this.#state = { phase: "failed" };
    }
  }

  /** Stop waiting (the panel closed, or the view did). */
  cancel(): void {
    this.#disarm();
    this.#state = { phase: "idle" };
  }

  #reveal(reason: RevealReason): void {
    this.#disarm();
    this.#state = { phase: "open" };
    this.#deps.onReveal(reason);
  }

  #arm(): void {
    this.#disarm();
    if (this.#deps.fallbackMs > 0) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (!this.waiting) return;
        const waited = this.#state.phase === "waiting-start" ? "start" : "commit";
        // Diagnostics: the runtime reported no load for the link's page in time.
        console.warn(`fleet: web view shown without a load event (waited for ${waited})`);
        this.#reveal("fallback");
      }, this.#deps.fallbackMs);
    }
  }

  #disarm(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
