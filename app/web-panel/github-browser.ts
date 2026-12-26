// The in-app GitHub browser: one native web view (app/web-panel/engine.ts) shown in a panel over
// Fleet's main view, reused for every GitHub link, its session kept in a persistent partition. No
// DOM or JSX here (the panel, app/web-panel/github-panel.tsx, renders it), so the tests drive it with
// a fake handle.
//
// Visibility: while the panel shows, `attachWebView` glues the view to the panel's placeholder (and
// owns its visibility). Leaving the panel (Home, Esc) or covering it (the Settings view, the wizard,
// the token screen) stops following and hides the view, which stays open for a quick reopen, on the
// page it was on. `dispose` closes it. Native visibility operations are serialized so an unawaited
// `setVisible(false)` never races a subsequent `attachWebView()`.
//
// Never blank: the view shows only once the page a link asked for has loaded (reveal-gate.ts). A new
// view requests its page at creation, hidden; a reused one is hidden, then navigated. Until the
// load, the panel shows its own loading state (`waiting`) under the hidden view.
//
// Back to Fleet: each link opens with its origin (the Fleet screen it was clicked on). Back from the
// link's own page (panel-history.ts), like Esc and the Fleet button, closes the panel and hands the
// origin to `onReturn`, which restores that screen.
//
// Reopen where you left it: the same link again (after a return to Fleet) shows the view at once on
// the page and history the user left, with the new click's screen as Back's target. Whether that
// page reloads in place as it reappears follows the link's run / job status (reopen-policy.ts);
// a reload keeps the URL (a `#step:N:L` hash too) and the history, and shows the loading bar only
// if it takes longer than QUIET_RELOAD_MS. Another link always starts fresh.
//
// Staying on GitHub: denext's `desktop.webViews.allowedOrigins` (denext.config.ts) limits what Fleet
// itself loads (`createWebView`, `navigate`) to github.com, but not the links the user follows in the
// view. A main-frame load off GitHub's site (github.com and its subdomains, over https: a README's
// link, a redirect) is stopped and handed to the system browser; if it had already committed, the
// view goes back to the last GitHub page.

import {
  nativeWebViews,
  type WebViewAnchor,
  type WebViewApi,
  type WebViewEventMap,
  type WebViewHandle,
} from "./engine.ts";
import { PanelHistory } from "./panel-history.ts";
import { RevealGate } from "./reveal-gate.ts";
import { type LinkStatus, reloadOnReopen } from "./reopen-policy.ts";

/** Only these URLs open at all (Fleet's links are GitHub's). */
const GITHUB_PREFIX = "https://github.com/";
/** The storage partition: persistent (not "ephemeral…"), so the GitHub sign-in survives launches. */
export const GITHUB_PARTITION = "fleet-github";
/** The same command from the page and the app menu this close together is one key press. */
const DUPLICATE_MS = 300;
/** The longest a link's page may take to load before the view shows anyway. */
const REVEAL_FALLBACK_MS = 10_000;
/** A quiet reload shows the loading bar only after this long. */
const QUIET_RELOAD_MS = 300;

/** The site the view stays on: github.com (sign-in, 2FA and passkeys too) and its subdomains. */
const GITHUB_HOST = "github.com";

/** Whether Fleet may open `url` (its GitHub allowlist: https://github.com/ with no port/creds). */
export function isGitHubUrl(url: string): boolean {
  if (!url.startsWith(GITHUB_PREFIX)) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === GITHUB_HOST && u.port === "" &&
      u.username === "" && u.password === "";
  } catch {
    return false;
  }
}

/** Whether `url` is a web URL (`http:` or `https:`) safe to hand off to the system browser. */
function isHttpOrHttps(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Whether the view may stay on `url`: GitHub's site over https (github.com, docs.github.com,
 * gist.github.com), or exact `about:blank`. Fails closed on any other scheme or malformed URL.
 */
export function staysInView(url: string): boolean {
  if (url === "about:blank") return true;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") {
      return false;
    }
    return u.hostname === GITHUB_HOST || u.hostname.endsWith(`.${GITHUB_HOST}`);
  } catch {
    return false;
  }
}

/** What the panel shows. */
export interface BrowserState {
  /** The panel is showing (or would be, once nothing covers it). */
  readonly open: boolean;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  /** The last failed load's message, until the next load starts. */
  readonly error: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** The native view has the keyboard (Fleet's page gets no keys then). */
  readonly viewFocused: boolean;
  /** The view is hidden until the link's page loads (the panel shows its loading state). */
  readonly waiting: boolean;
  /** The panel has a Fleet screen to return to (Back from the link's own page goes there). */
  readonly canReturn: boolean;
}

/** A toolbar / keyboard / menu command. */
export type BrowserCommand = "back" | "forward" | "reload" | "home" | "external";

/** What the panel and the app menu drive (any origin type). */
export type BrowserControls = Pick<GitHubBrowser, "command" | "setAnchor" | "subscribe">;

/** Where a link went. */
export type OpenOutcome = "panel" | "browser" | "refused";

/** Lifecycle of the native WebView handle. */
export type ViewProvision =
  | { readonly status: "unprobed" }
  | { readonly status: "unsupported" }
  | {
    readonly status: "creating";
    readonly api: WebViewApi;
    readonly promise: Promise<WebViewHandle | null>;
    readonly initialUrl: string;
  }
  | { readonly status: "ready"; readonly api: WebViewApi; readonly view: WebViewHandle }
  | { readonly status: "disposed" };

/** Navigation phase of an open panel session. */
export type PanelNav =
  | { readonly kind: "waiting-reveal" }
  | { readonly kind: "quiet-reload"; readonly timer: ReturnType<typeof setTimeout> | undefined }
  | { readonly kind: "loading" }
  | { readonly kind: "bouncing-off-github" }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly error: string };

/** Explicit session state of the panel. */
export type PanelSession<O> =
  | {
    readonly open: false;
    readonly link: string;
    readonly hiddenAt: number;
    readonly statusAtHide: LinkStatus;
  }
  | {
    readonly open: true;
    readonly link: string;
    readonly origin: { readonly value: O } | null;
    readonly nav: PanelNav;
  };

export interface GitHubBrowserDeps<O = unknown> {
  /** The system browser (denext/mobile `openExternal`). */
  openExternal(url: string): Promise<unknown>;
  /** The web view API, or `null` without one (default: feature-detected). */
  webViews?: () => Promise<WebViewApi | null>;
  /** The view lost the keyboard: the page should take it back (focus its own element). */
  onViewBlur?: () => void;
  /** The panel closed back to Fleet: restore the screen the link was opened from. */
  onReturn?: (origin: O) => void;
  /** At most this long hidden waiting for a page before the view shows anyway (0: no limit). */
  revealFallbackMs?: number;
  /** A link's run / job status from Fleet's snapshot (default: unknown). */
  linkStatus?: (url: string) => LinkStatus;
  /** How long a stale page's reload stays quiet before the loading bar shows. */
  quietReloadMs?: number;
  now?: () => number;
}

const CLOSED_STATE: BrowserState = {
  open: false,
  url: "",
  title: "",
  loading: false,
  error: null,
  canGoBack: false,
  canGoForward: false,
  viewFocused: false,
  waiting: false,
  canReturn: false,
};

export class GitHubBrowser<O = unknown> {
  #deps: GitHubBrowserDeps<O>;
  #state: BrowserState = CLOSED_STATE;
  #listeners = new Set<(s: BrowserState) => void>();
  #apiProbe: Promise<WebViewApi | null> | null = null;
  #provision: ViewProvision = { status: "unprobed" };
  #session: PanelSession<O> = { open: false, link: "", hiddenAt: 0, statusAtHide: null };
  #openSeq = 0;
  #pendingOpen: { readonly url: string; readonly origin: [O] | []; readonly seq: number } | null =
    null;

  #anchor: WebViewAnchor | null = null;
  #detach: (() => void) | null = null;
  #covered = false;
  #pendingHides = 0;
  #visDirty = false;

  #last: { cmd: BrowserCommand; source: "page" | "menu"; at: number } | null = null;
  /** The last github.com page the view committed (where a committed off-GitHub load returns). */
  #lastGitHub = "";
  /** The off-GitHub URL last handed to the system browser (its load and URL events are one hand-off). */
  #handedOff = "";
  #history: PanelHistory;
  #gate: RevealGate;
  /** The window zoom (a factor, lib/zoom.ts) the GitHub page shows too. */
  #zoom = 1;

  constructor(deps: GitHubBrowserDeps<O>) {
    this.#deps = deps;
    this.#history = new PanelHistory({ now: deps.now });
    this.#gate = new RevealGate({
      fallbackMs: deps.revealFallbackMs ?? REVEAL_FALLBACK_MS,
      onReveal: (reason) => {
        if (reason === "fallback") {
          const settledUrl = this.#state.url || this.#session.link;
          if (settledUrl && staysInView(settledUrl)) this.#history.settle(settledUrl);
        }
        if (this.#session.open && this.#session.nav.kind === "waiting-reveal") {
          this.#setNav(this.#state.loading ? { kind: "loading" } : { kind: "ready" });
        }
        this.#set({ waiting: false });
        this.#syncVisibility();
      },
    });
  }

  get state(): BrowserState {
    return this.#state;
  }

  /** The panel is on screen: open, and no other screen of Fleet's covers it. */
  get showing(): boolean {
    return this.#session.open && !this.#covered;
  }

  /** Current native view provision status (diagnostics/tests). */
  get provisionStatus(): ViewProvision["status"] {
    return this.#provision.status;
  }

  #isDisposed(): boolean {
    return this.#provision.status === "disposed";
  }

  /** Hear every state change; returns the unsubscribe. */
  subscribe(fn: (s: BrowserState) => void): () => void {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  }

  #set(patch: Partial<BrowserState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const fn of [...this.#listeners]) fn(this.#state);
  }

  #setNav(nav: PanelNav): void {
    if (!this.#session.open) return;
    if (this.#session.nav.kind === "quiet-reload" && this.#session.nav.timer !== undefined) {
      clearTimeout(this.#session.nav.timer);
    }
    this.#session = { ...this.#session, nav };
  }

  #endQuiet(): void {
    if (!this.#session.open || this.#session.nav.kind !== "quiet-reload") return;
    if (this.#session.nav.timer !== undefined) clearTimeout(this.#session.nav.timer);
    this.#session = { ...this.#session, nav: { kind: "ready" } };
  }

  #isQuietReload(): boolean {
    return this.#session.open && this.#session.nav.kind === "quiet-reload";
  }

  #isBouncing(): boolean {
    return this.#session.open && this.#session.nav.kind === "bouncing-off-github";
  }

  #webViews(): Promise<WebViewApi | null> {
    if (this.#provision.status === "unsupported" || this.#provision.status === "disposed") {
      return Promise.resolve(null);
    }
    if (this.#provision.status === "ready" || this.#provision.status === "creating") {
      return Promise.resolve(this.#provision.api);
    }
    this.#apiProbe ??= (this.#deps.webViews ?? (() => nativeWebViews()))()
      .then((api) => {
        if (!api && this.#provision.status === "unprobed") {
          this.#provision = { status: "unsupported" };
        }
        return api;
      })
      .catch(() => {
        if (this.#provision.status === "unprobed") {
          this.#provision = { status: "unsupported" };
        }
        return null;
      });
    return this.#apiProbe;
  }

  #external(url: string): void {
    void this.#deps.openExternal(url).catch((err) =>
      console.error("fleet: open:", err instanceof Error ? err.message : String(err))
    );
  }

  /**
   * Open a GitHub link: in the panel when this window hosts web views (navigating the one view when
   * it is already open), else in the system browser. Anything off GitHub is refused.
   */
  async open(url: string, ...origin: [O] | []): Promise<OpenOutcome> {
    if (!isGitHubUrl(url)) return "refused";
    if (this.#isDisposed()) return "refused";
    const seq = ++this.#openSeq;
    const api = await this.#webViews();
    if (this.#isDisposed()) return "refused";
    if (!api) {
      if (this.#openSeq !== seq) return "browser";
      this.#external(url);
      return "browser";
    }
    if (this.#provision.status === "ready") {
      if (this.#openSeq !== seq) return "panel";
      const existing = this.#provision.view;
      if (url === this.#session.link && this.#gate.open && !this.#session.open) {
        this.#resume(existing, origin);
        return "panel";
      }
      this.#navigateExisting(existing, url, origin);
      return "panel";
    }
    // View is not created yet (either unprobed -> creating, or already creating).
    // Record the latest requested open so concurrent open(url2) during #create(url1) wins.
    this.#pendingOpen = { url, origin, seq };
    const initialUrl = this.#provision.status === "creating" ? this.#provision.initialUrl : url;
    const view = await this.#create(api, url);
    if (this.#isDisposed()) return "refused";
    if (!view) {
      if (this.#openSeq === seq) {
        this.#pendingOpen = null;
        this.#external(url);
      }
      return "browser";
    }
    // If a newer open() superseded us while #create was in flight, let that caller drive it.
    if (this.#openSeq !== seq) return "panel";
    const pending = this.#pendingOpen;
    this.#pendingOpen = null;
    if (!pending) return "panel";
    if (pending.url !== initialUrl) {
      // The view was created for url1, but url2 superseded it while creating: navigate to url2.
      this.#navigateExisting(view, pending.url, pending.origin);
    } else {
      this.#begin(pending.url, pending.origin);
    }
    return "panel";
  }

  #navigateExisting(view: WebViewHandle, url: string, origin: [O] | []): void {
    // Hidden first, so neither the page it was on nor a blank one shows; shown on the new load.
    this.#hide(true);
    this.#gate.close(false);
    this.#begin(url, origin);
    void view.navigate(url).catch((err) => this.#failed(err));
  }

  /** The same link again: the view as the user left it, shown at once (reloaded if stale). */
  #resume(view: WebViewHandle, origin: [O] | []): void {
    const prev = this.#session.open
      ? { link: this.#session.link, hiddenAt: this.#now(), statusAtHide: null as LinkStatus }
      : this.#session;
    const originBox = origin.length > 0 ? { value: origin[0] as O } : null;
    const stale = reloadOnReopen(
      prev.statusAtHide,
      this.#status(prev.link),
      this.#now() - prev.hiddenAt,
    );
    this.#session = {
      open: true,
      link: prev.link,
      origin: originBox,
      nav: { kind: "ready" },
    };
    this.#set({ open: true, error: null, waiting: false, canReturn: originBox !== null });
    this.#syncVisibility();
    if (!stale) return;
    const timer = setTimeout(() => {
      if (!this.#isQuietReload()) return;
      this.#setNav({ kind: "loading" });
      this.#set({ loading: true });
    }, this.#deps.quietReloadMs ?? QUIET_RELOAD_MS);
    this.#setNav({ kind: "quiet-reload", timer });
    this.#history.expect("reload");
    void view.reload().catch((err) => this.#failed(err));
  }

  #status(url: string): LinkStatus {
    return this.#deps.linkStatus?.(url) ?? null;
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  /** A link's panel session starts: its origin, its history, the toolbar waiting for its page. */
  #begin(url: string, origin: [O] | []): void {
    this.#endQuiet();
    const originBox = origin.length > 0 ? { value: origin[0] as O } : null;
    this.#history.reset();
    this.#session = {
      open: true,
      link: url,
      origin: originBox,
      nav: this.#gate.waiting ? { kind: "waiting-reveal" } : { kind: "loading" },
    };
    this.#set({
      open: true,
      url,
      title: "",
      error: null,
      loading: true,
      waiting: this.#gate.waiting,
      canReturn: originBox !== null,
    });
    this.#syncVisibility();
  }

  /** The view, created once (a second open while it is being created waits for the same one). */
  #create(api: WebViewApi, url: string): Promise<WebViewHandle | null> {
    if (this.#provision.status === "creating") return this.#provision.promise;
    const promise = api.createWebView({
      url,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      // Shown by `attachWebView` once it has measured the placeholder.
      visible: false,
      partition: GITHUB_PARTITION,
      allowPopups: "same-view",
      downloads: "browser",
      permissions: "deny",
    }).then((view) => {
      if (this.#provision.status === "disposed") {
        // Disposed while createWebView was in flight: close immediately so no orphan view leaks.
        void view.close().catch(() => {});
        return null;
      }
      this.#provision = { status: "ready", api, view };
      if (this.#zoom !== 1) this.#applyZoom(view);
      // The page was requested at creation (hidden); its "loading" may come before this listener.
      this.#gate.close(true);
      this.#listen(view);
      return view;
    }, (err) => {
      // `unsupported` (or anything else): this engine has no views after all; the system browser
      // takes GitHub links from now on.
      console.error("fleet: web view:", err instanceof Error ? err.message : String(err));
      if (this.#provision.status !== "disposed") {
        this.#provision = { status: "unsupported" };
      }
      this.#apiProbe = Promise.resolve(null);
      return null;
    });
    this.#provision = { status: "creating", api, promise, initialUrl: url };
    return promise;
  }

  #currentView(): WebViewHandle | null {
    return this.#provision.status === "ready" ? this.#provision.view : null;
  }

  #listen(view: WebViewHandle): void {
    view.on("title", ({ title }) => {
      if (this.#currentView() !== view) return;
      if (!this.#isBouncing()) this.#set({ title });
    });
    view.on("url", ({ url, canGoBack, canGoForward }) => {
      if (this.#currentView() !== view) return;
      if (!staysInView(url)) return this.#leaveGitHub(view, url, true, canGoBack);
      this.#history.committed(url, this.#gate.waiting);
      this.#lastGitHub = url;
      this.#handedOff = "";
      if (this.#isBouncing()) {
        this.#setNav(this.#state.loading ? { kind: "loading" } : { kind: "ready" });
      }
      this.#set({ url, canGoBack, canGoForward });
    });
    view.on("load", (e) => {
      if (this.#currentView() !== view) return;
      this.#onLoad(view, e);
    });
    view.on("focus-change", ({ focused }) => {
      if (this.#currentView() !== view) return;
      this.#set({ viewFocused: focused });
      if (!focused) this.#deps.onViewBlur?.();
    });
    view.on("closed", () => {
      if (this.#currentView() !== view) return;
      this.#detach = null;
      this.#pendingHides = 0;
      this.#visDirty = false;
      this.#provision = { status: "unprobed" };
      this.#gate.cancel();
      this.#endQuiet();
      this.#session = { open: false, link: "", hiddenAt: 0, statusAtHide: null };
      this.#set(CLOSED_STATE);
    });
  }

  /** A main-frame load event: the reveal gate, the loading bar (quiet for a reopen's reload). */
  #onLoad(view: WebViewHandle, { state, url, error }: WebViewEventMap["load"]): void {
    if (state !== "loading") return this.#loadEnded(state, url, error?.message);
    if (url && !staysInView(url)) return this.#leaveGitHub(view, url, false, false);
    this.#gate.load(state);
    if (!this.#isQuietReload()) {
      if (this.#session.open && !this.#gate.waiting && !this.#isBouncing()) {
        this.#setNav({ kind: "loading" });
      }
      this.#set({ loading: true, error: null });
    }
  }

  /** A load reached `state` (the page painted, finished or failed). */
  #loadEnded(
    state: "interactive" | "complete" | "failed",
    url: string | undefined,
    error: string | undefined,
  ): void {
    const revealed = this.#gate.load(state);
    if (revealed && url && staysInView(url)) this.#history.settle(url);
    this.#endQuiet();
    if (state === "failed") {
      const msg = error || "The page did not load.";
      this.#history.clearPending();
      this.#setNav({ kind: "failed", error: msg });
      this.#set({ loading: false, waiting: false, error: msg });
    } else if (state === "complete") {
      if (this.#session.open && !this.#isBouncing()) {
        this.#setNav({ kind: "ready" });
      }
      this.#set({ loading: false });
    }
  }

  /**
   * A main-frame load off github.com: the system browser takes it (once per URL), the view stops
   * it, and when it had committed (`committed`) the view returns to the last GitHub page.
   */
  #leaveGitHub(view: WebViewHandle, url: string, committed: boolean, canGoBack: boolean): void {
    if (this.#handedOff !== url) {
      this.#handedOff = url;
      if (isHttpOrHttps(url)) this.#external(url);
    }
    void view.stop().catch(() => {});
    if (!committed) return;
    this.#setNav({ kind: "bouncing-off-github" });
    this.#set({ loading: false });
    this.#history.expect("bounce");
    const back = canGoBack
      ? view.back()
      : this.#lastGitHub
      ? view.navigate(this.#lastGitHub)
      : Promise.resolve(this.home());
    void back.catch((err) => this.#failed(err));
  }

  #failed(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.#gate.fail();
    this.#endQuiet();
    this.#history.clearPending();
    this.#setNav({ kind: "failed", error: msg });
    this.#set({ loading: false, waiting: false, error: msg });
  }

  /** Whether the native view should currently be attached and visible. */
  #wantShown(): boolean {
    return this.#provision.status === "ready" &&
      this.#anchor !== null &&
      this.#session.open &&
      !this.#covered &&
      this.#gate.open;
  }

  /** Reconcile native view visibility, serializing against any in-flight `setVisible(false)`. */
  #syncVisibility(): void {
    if (this.#pendingHides > 0) {
      this.#visDirty = true;
      return;
    }
    if (this.#wantShown()) {
      if (this.#detach || this.#provision.status !== "ready" || !this.#anchor) return;
      this.#detach = this.#provision.api.attachWebView(this.#provision.view, this.#anchor);
      return;
    }
    if (this.#detach) {
      this.#hide(false);
    }
  }

  /** Stop following and hide the view (it stays open). */
  #hide(_forceSetVisible: boolean): void {
    this.#detach?.();
    this.#detach = null;
    const view = this.#currentView();
    if (!view) return;
    this.#runHide(view);
  }

  #runHide(view: WebViewHandle): void {
    this.#pendingHides++;
    const done = () => {
      this.#pendingHides = Math.max(0, this.#pendingHides - 1);
      if (this.#pendingHides === 0 && this.#visDirty) {
        this.#visDirty = false;
        this.#syncVisibility();
      }
    };
    void view.setVisible(false).then(done, done);
  }

  /** The panel's placeholder mounted (the view follows it) or unmounted (`null`: hidden). */
  setAnchor(anchor: WebViewAnchor | null): void {
    if (anchor === this.#anchor) return;
    const prev = this.#anchor;
    this.#anchor = anchor;
    if (prev !== null && anchor === null) {
      this.#hide(false);
      return;
    }
    if (prev !== null) this.#hide(false);
    this.#syncVisibility();
  }

  /** An HTML screen of Fleet's covers the panel: the native view (drawn above HTML) hides. */
  setCovered(covered: boolean): void {
    if (covered === this.#covered) return;
    this.#covered = covered;
    if (covered) this.#hide(false);
    else this.#syncVisibility();
  }

  /**
   * Run a command. The page's keydown and the app menu's accelerator can both see one key press;
   * the second within a moment of the first, from the other source, is dropped.
   */
  command(cmd: BrowserCommand, source: "page" | "menu" = "page"): void {
    if (this.#echo(cmd, source)) return;
    if (cmd === "home") return this.home();
    if (cmd === "external") return this.#openCurrentExternally();
    const view = this.#currentView();
    if (!view || !this.#session.open) return;
    if (cmd === "back") return this.#back(view);
    if (cmd === "reload") return this.#reload(view);
    this.#history.expect("forward");
    void view.forward().catch((err) => this.#failed(err));
  }

  /** Reload; after a failed first load, the view waits for the reloaded page before showing. */
  #reload(view: WebViewHandle): void {
    this.#endQuiet();
    if (!this.#gate.open) {
      this.#gate.close(false);
      this.#setNav({ kind: "waiting-reveal" });
      this.#set({ waiting: true, error: null });
    } else {
      this.#setNav({ kind: "loading" });
      this.#set({ error: null });
    }
    this.#history.expect("reload");
    void view.reload().catch((err) => this.#failed(err));
  }

  /** Back: within GitHub, or from the link's own page (or with no history) back to Fleet. */
  #back(view: WebViewHandle): void {
    const { canGoBack, canReturn } = this.#state;
    if ((this.#history.atStart || !canGoBack) && canReturn) return this.home();
    if (!canGoBack) return;
    this.#history.expect("back");
    void view.back().catch((err) => this.#failed(err));
  }

  /** Whether `cmd` repeats the other source's same command of a moment ago (records this one). */
  #echo(cmd: BrowserCommand, source: "page" | "menu"): boolean {
    const at = this.#now();
    const last = this.#last;
    if (last && last.cmd === cmd && last.source !== source && at - last.at < DUPLICATE_MS) {
      return true;
    }
    this.#last = { cmd, source, at };
    return false;
  }

  /** The panel's current page in the system browser. */
  #openCurrentExternally(): void {
    const url = this.#state.url;
    if (url.startsWith("https://") || url.startsWith("http://")) this.#external(url);
  }

  /** Back to Fleet's own view: the panel closes and the view hides, kept for the next link. */
  home(): void {
    if (!this.#session.open) return;
    const origin = this.#session.origin;
    const link = this.#session.link;
    this.#endQuiet();
    this.#session = {
      open: false,
      link,
      hiddenAt: this.#now(),
      statusAtHide: this.#status(link),
    };
    this.#hide(false);
    // A load still pending keeps going hidden; the next link closes the gate again.
    this.#set({ open: false, viewFocused: false, waiting: false, canReturn: false });
    if (origin) this.#deps.onReturn?.(origin.value);
  }

  /**
   * The window zoom (a factor: 1.5 for 150%), for the GitHub page as well: the view's own page zoom
   * where its engine has one (`setZoom`, `webViewCapabilities().zoom`); elsewhere it stays at 100%.
   */
  setZoom(factor: number): void {
    if (!Number.isFinite(factor) || factor <= 0 || factor === this.#zoom) return;
    this.#zoom = factor;
    const view = this.#currentView();
    if (view) this.#applyZoom(view);
  }

  #applyZoom(view: WebViewHandle): void {
    const set = (view as { setZoom?: (factor: number) => Promise<void> }).setZoom;
    if (typeof set !== "function") return;
    void set.call(view, this.#zoom).catch(() => {
      // An engine without page zoom for its views: GitHub's page stays at 100%.
    });
  }

  /** Close the view for good (Fleet's page unmounting). */
  dispose(): void {
    this.#detach?.();
    this.#detach = null;
    this.#pendingHides = 0;
    this.#visDirty = false;
    const view = this.#currentView();
    this.#provision = { status: "disposed" };
    this.#pendingOpen = null;
    this.#gate.cancel();
    this.#endQuiet();
    this.#history.reset();
    this.#session = { open: false, link: "", hiddenAt: 0, statusAtHide: null };
    this.#set(CLOSED_STATE);
    void view?.close().catch(() => {});
  }
}
