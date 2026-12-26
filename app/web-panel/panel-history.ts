// Where the web view is in the panel's own history: the view is reused, so its back list still holds
// the pages of earlier panel sessions, and `canGoBack` alone can't tell the first page of this
// session from a later one. Back from the first page returns to Fleet instead (github-browser.ts).
//
// It counts the view's main-frame URL changes since the link opened: the first one is the link's own
// page (index 0), each later distinct URL a new entry, except those Fleet caused by a history
// command (Back steps down, Forward up, Reload and a return from an off-GitHub page stay). Events
// arriving while the link's initial page is still settling (provisional KVO URLs, server redirects,
// late events from the previous session) and edge-only repeats for the same URL (when `canGoBack`
// or `canGoForward` flips on commit/finish) stay at the current index.

/** What caused the next URL change (`null`: the page itself, a new entry). */
export type HistoryCause = "back" | "forward" | "reload" | "bounce";

/** Default lifetime for an expected navigation cause before it expires. */
const DEFAULT_CAUSE_TTL_MS = 10_000;

interface PendingCause {
  readonly cause: HistoryCause;
  readonly at: number;
}

export interface PanelHistoryOptions {
  readonly now?: () => number;
  readonly causeTtlMs?: number;
}

export class PanelHistory {
  #index = 0;
  #first = true;
  #url = "";
  #pending: PendingCause[] = [];
  #now: () => number;
  #causeTtlMs: number;

  constructor(opts: PanelHistoryOptions = {}) {
    this.#now = opts.now ?? Date.now;
    this.#causeTtlMs = opts.causeTtlMs ?? DEFAULT_CAUSE_TTL_MS;
  }

  /** At the link's own page: Back returns to Fleet. */
  get atStart(): boolean {
    return this.#index === 0;
  }

  /** Number of pending expected causes currently queued (tests). */
  get pendingCount(): number {
    this.#prune();
    return this.#pending.length;
  }

  /** A new link opened: its page is entry 0. */
  reset(): void {
    this.#index = 0;
    this.#first = true;
    this.#url = "";
    this.#pending = [];
  }

  /** Record the final committed URL when the link's initial load opens the reveal gate. */
  settle(url: string): void {
    if (!url || this.#index !== 0) return;
    this.#first = false;
    this.#url = url;
  }

  /** Fleet is about to cause a URL change; queued so rapid commands don't overwrite each other. */
  expect(cause: HistoryCause): void {
    this.#prune();
    this.#pending.push({ cause, at: this.#now() });
  }

  /** Discard pending expected causes (e.g. when a navigation fails before committing). */
  clearPending(): void {
    this.#pending = [];
  }

  #prune(): void {
    if (this.#pending.length === 0 || this.#causeTtlMs <= 0) return;
    const cutoff = this.#now() - this.#causeTtlMs;
    while (this.#pending.length > 0 && this.#pending[0].at < cutoff) {
      this.#pending.shift();
    }
  }

  /** The view reported a main-frame URL / history-edge event. */
  committed(url: string, settling = false): void {
    this.#prune();
    const next = this.#pending.shift();
    const cause = next?.cause ?? null;
    if (cause === "back") {
      this.#first = false;
      this.#url = url;
      this.#index = Math.max(0, this.#index - 1);
      return;
    }
    if (cause === "forward") {
      this.#first = false;
      this.#url = url;
      this.#index++;
      return;
    }
    if (cause === "reload" || cause === "bounce") {
      this.#first = false;
      this.#url = url;
      return;
    }
    if (settling || this.#first) {
      this.#first = false;
      this.#url = url;
      return;
    }
    if (url === this.#url) return;
    this.#url = url;
    this.#index++;
  }
}
