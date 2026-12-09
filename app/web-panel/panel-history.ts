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

export class PanelHistory {
  #index = 0;
  #first = true;
  #url = "";
  #expect: HistoryCause | null = null;

  /** At the link's own page: Back returns to Fleet. */
  get atStart(): boolean {
    return this.#index === 0;
  }

  /** A new link opened: its page is entry 0. */
  reset(): void {
    this.#index = 0;
    this.#first = true;
    this.#url = "";
    this.#expect = null;
  }

  /** Record the final committed URL when the link's initial load opens the reveal gate. */
  settle(url: string): void {
    if (!url || this.#index !== 0) return;
    this.#first = false;
    this.#url = url;
  }

  /** Fleet is about to cause the next URL change. */
  expect(cause: HistoryCause): void {
    this.#expect = cause;
  }

  /** The view reported a main-frame URL / history-edge event. */
  committed(url: string, settling = false): void {
    const cause = this.#expect;
    if (cause === "back") {
      this.#expect = null;
      this.#first = false;
      this.#url = url;
      this.#index = Math.max(0, this.#index - 1);
      return;
    }
    if (cause === "forward") {
      this.#expect = null;
      this.#first = false;
      this.#url = url;
      this.#index++;
      return;
    }
    if (cause === "reload" || cause === "bounce") {
      this.#expect = null;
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
