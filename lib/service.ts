// The backend service: finds a token (the GitHub CLI's, else one pasted earlier from the secure
// store), and is event-driven where it can be: GitHub's state arrives as webhook deliveries
// (`applyHook`), the runner scheduler's as file changes (`localStateChanged`, from
// lib/state-watch.ts), each pushed to the listeners at once. The REST poll is then a safety net:
// every 15 min, once after deliveries go quiet for 5 min, and on Refresh (lib/budget.ts). Without
// webhooks it polls every 15 s while a window is visible and every 60 s otherwise (or later, while
// backing off). It posts the native notifications once each, and tells listeners (the pages, the
// tray) when the snapshot changed. Everything that touches the machine is injected
// (`ServiceDeps`), so the tests run it with fakes. The token stays inside: no method returns it,
// nothing logs it.

import { createGitHubClient, type GitHubClient } from "./github.ts";
import type { AuthState, Snapshot } from "./model.ts";
import {
  diffObservation,
  EventLog,
  type FleetEvent,
  type NewEvent,
  restoreTracker,
  type TrackerState,
} from "./events.ts";
import { type FleetNotification, pendingNotifications, type SeenKeys } from "./notify.ts";
import { type PersistedState, Poller } from "./poller.ts";

import { HOOK_GAP_MS, pollPlan } from "./budget.ts";
import type { HealthState } from "./health.ts";
import { type HookDelivery, hooksState, isStaleDelivery } from "./hooks.ts";
import { backfillEvents, backfillFrom, dropLogged } from "./backfill.ts";
import { AGENT_HEARTBEAT_MS, type AgentSnapshot, buildAgentSnapshot } from "./agent-snapshot.ts";
import {
  applySettings,
  type FleetSettings,
  ownerLogins,
  settings as activeSettings,
  type SettingsResult,
  startupSettings,
  validateSettings,
} from "./settings.ts";
import { COARSE_KEEP_MS, type HistoryDoc, HistoryStore } from "./history.ts";
import { backfillHistory } from "./history.ts";
import { estimatesOf } from "./estimate.ts";
import { backfillIntervals, jobRecord, poolSamples } from "./history-sources.ts";
import { type PoolDetail, poolDetail } from "./pool-detail.ts";
import type { HistoryRange } from "./history.ts";
import { rowsOf } from "./snapshot.ts";
import { currentPools } from "./pools.ts";
import { ciEvent, type CiOwnership, type CiRecord, ownershipOf } from "./ci-ledger.ts";
import { healthEvent, healthProblems, healthTransitions } from "./health-watch.ts";
import {
  discoverToken,
  listOwnerRepos,
  type RepoChoice,
  type TokenInfo,
  tokenKind,
} from "./discover.ts";
/** A page that hasn't said it's visible for this long counts as hidden (it may be suspended). */
export const VISIBLE_TTL_MS = 30_000;
/** The secure-store key of a pasted token. */
export const TOKEN_KEY = "github-token";
/**
 * A poll still running after this long is stuck (each request has its own 20 s deadline, so only
 * a bug gets here): the next poll goes ahead without it, and its late result is ignored.
 */
export const POLL_STUCK_MS = 2 * 60_000;
/**
 * A failed poll (a 5xx, the network) is retried after this long, doubling with each failure in a
 * row up to the poll interval, instead of waiting for the next interval (15 min with webhooks).
 */
export const POLL_RETRY_MS = 60_000;
/** The usage history is written at most this often (and on quit). */
export const HISTORY_SAVE_MS = 2 * 60_000;

/** A secret store (the extension's own `host.secureStore`). */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** What the service needs from the machine. */
export interface ServiceDeps {
  /** `gh auth token`'s output, trimmed, or `null` when gh is missing or not signed in. */
  readonly ghToken: () => Promise<string | null>;
  readonly secrets: SecretStore;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Post a native notification (best effort). */
  readonly notify: (n: FleetNotification) => void | Promise<void>;
  /**
   * Whether the runner watchdog posts its alerts here through Fleet Notifier (lib/notifier.ts):
   * Fleet then leaves out the notices those alerts already cover. Absent: never.
   */
  readonly watchdogNotifies?: () => boolean;
  /** The persisted state (no token in it). */
  readonly load: () => Promise<PersistedState | null>;
  readonly save: (s: PersistedState) => Promise<void>;
  /** The event log and its tracker (`{ log, tracker }`), or `null`. */
  readonly loadLog?: () => Promise<unknown>;
  readonly saveLog?: (data: { log: unknown; tracker: TrackerState }) => Promise<void>;
  /** Write the agents' snapshot (snapshot.json) after every poll and webhook update. */
  readonly saveAgentSnapshot?: (s: AgentSnapshot) => Promise<void>;
  /** Append newly logged events to the append-only journal (fleet-events.jsonl). */
  readonly appendJournal?: (events: readonly FleetEvent[]) => Promise<void>;
  /**
   * The webhook spool's deliveries received after `since` (ms): the back-fill of what happened
   * while Fleet was closed. Absent (or `[]`) without a spool.
   */
  readonly readSpool?: (since: number) => Promise<HookDelivery[]>;
  /** The journal's last `seq`, so the log never numbers below it after a restart. */
  readonly journalLastSeq?: () => Promise<number>;
  /**
   * The watchdog's local pool health, merged over the variable's (a fixed reader, for tests); see
   * `localHealthFor` for one that follows the settings.
   */
  readonly localHealth?: (variable: HealthState) => Promise<HealthState>;
  /** The local health reader the settings call for (the runner scheduler integration's), if any. */
  readonly localHealthFor?: (
    s: FleetSettings,
  ) => ((variable: HealthState) => Promise<HealthState>) | undefined;
  /** The settings file and the machine's local config (raw), for startup. Absent: the defaults. */
  readonly loadSettings?: () => Promise<{ settingsRaw: unknown; localConfigRaw: unknown }>;
  /** Write the settings file. */
  readonly saveSettings?: (s: FleetSettings) => Promise<void>;
  readonly setTimeout?: (fn: () => void, ms: number) => number;
  readonly clearTimeout?: (id: number) => void;
  /** Each GitHub request's deadline (tests shorten it; default the client's 20 s). */
  readonly requestTimeoutMs?: number;
  /** The usage history file (`fleet-history.json`): `null` when there is none. */
  readonly loadHistory?: () => Promise<unknown>;
  readonly saveHistory?: (doc: HistoryDoc) => Promise<void>;
  /** The event journal (both files), oldest first: the history's first-run back-fill. */
  readonly readJournal?: () => Promise<FleetEvent[]>;
  /** Where a recovered fault is noted (never a token or a payload). Default `console.warn`. */
  readonly warn?: (message: string) => void;
  /**
   * The `ci` MCP server's ledger (lib/ci-ledger.ts): the records appended since the previous call
   * (everything held on the first). Each new one becomes an event, and dispatches / re-runs name a
   * run's owner and purpose on its card. Absent: no ledger.
   */
  readonly readCiLedger?: () => Promise<CiRecord[]>;
  /** How often the ledger is read (default {@linkcode CI_LEDGER_POLL_MS}). */
  readonly ciLedgerPollMs?: number;
}

/** The `ci` ledger is read this often. */
const CI_LEDGER_POLL_MS = 3_000;
/** On a log with no lines yet, ledger records this recent still become events at startup. */
const CI_FRESH_MS = 60 * 60_000;

/** A token's check result. */
export type TokenCheck = { ok: true } | { ok: false; message: string };

/** The service. */
export interface FleetService {
  /** Find a token and start polling. */
  start(): Promise<void>;
  /** The snapshot now (a placeholder before the first poll). */
  snapshot(): Snapshot;
  /** A page reports whether it is visible; a hidden → visible flip polls now if due. */
  visibility(visible: boolean): void;
  /** Poll now. */
  refresh(): Promise<void>;
  /** Check a pasted token against GitHub, store it and use it. */
  setToken(token: string): Promise<TokenCheck>;
  /** Try the GitHub CLI again. */
  retryGh(): Promise<boolean>;
  /** Forget the stored token. */
  clearToken(): Promise<void>;
  /** Go on without a token (public data only). */
  usePublic(): Promise<void>;
  /** Called after every poll (and auth change). Returns the unsubscribe. */
  onChange(fn: (snap: Snapshot) => void): () => void;
  /** Webhooks: whether this instance receives them (the receiver is listening). */
  setHooksEnabled(on: boolean, via?: "listener" | "spool"): void;
  /** A verified delivery arrived (any event, ping included): the "last delivery" time. */
  hookVerified(at: number): void;
  /** Apply a verified workflow_job / workflow_run delivery; resolves once it's in the log. */
  applyHook(d: HookDelivery): Promise<void>;
  /**
   * The runner scheduler rewrote its state files (lib/state-watch.ts): re-merge them over the last
   * health read, with no GitHub request, and push the snapshot when the pools changed. Resolves
   * once applied.
   */
  localStateChanged(): Promise<void>;
  /** Whether the scheduler's state files are being watched (shown as the status line's source). */
  setWatching(on: boolean): void;
  /**
   * Back-fill the log from the webhook spool: what happened while Fleet was closed, at its real
   * times, never notified. Idempotent (de-duplicated against the log); resolves to the lines added.
   */
  backfill(): Promise<number>;
  /** The event log after `seq` (everything when `seq` is from before a restart of the log). */
  events(seq: number): { events: FleetEvent[]; lastSeq: number };
  /** Log something the user did (a control) to the event log. */
  logAction(event: Omit<NewEvent, "at" | "user">): Promise<void>;
  /** Pause or resume native notifications (conditions are still marked, so resuming is quiet). */
  setNotificationsPaused(paused: boolean): Promise<void>;
  readonly notificationsPaused: boolean;
  /** Persisted app prefs (first launch, start-at-login defaulted). Loaded by `start()`. */
  prefs(): FleetPrefs;
  setPrefs(p: Partial<FleetPrefs>): Promise<void>;
  /** The GitHub client and poller for controls (`null` without a token / before start). */
  github(): { client: GitHubClient; poller: Poller; canWrite: boolean } | null;
  /** The settings in force (loaded by `start()`). */
  settings(): FleetSettings;
  /** Resolves once the startup settings are loaded (before the first poll). */
  settingsReady(): Promise<void>;
  /**
   * Validate, save and apply new settings; the watched repos are re-read and a poll follows.
   * Resolves the problems instead when they don't validate (nothing changes then).
   */
  saveSettings(raw: unknown): Promise<SettingsResult>;
  /** Called after settings were applied (`previous`: what was in force before). */
  onSettings(fn: (s: FleetSettings, previous: FleetSettings) => void): () => void;
  /** Ask the window for the Settings view (the tray's Settings…); `settingsShown` clears it. */
  requestSettings(): void;
  settingsShown(): void;
  /** Who the token is and what it may do (the wizard's sign-in step). */
  tokenInfo(): Promise<TokenInfo>;
  /** An owner's repos, for the wizard's repo step. */
  ownerRepos(owner: string, kind: "org" | "user"): Promise<RepoChoice[]>;
  /** A pool's detail screen (or `github`): its history over `range`, recent jobs and events. */
  poolDetail(pool: string, range: HistoryRange): PoolDetail;
  /** The usage history (the Logs tab finds a job's record in it). */
  history(): HistoryStore;
  /** Resolves once the history is loaded (and back-filled on the first run). */
  historyReady(): Promise<void>;
  /** Write the usage history now if it changed (on quit). */
  flushHistory(): Promise<void>;
  /** Stop the timers. */
  stop(): void;
}

/** Prefs kept in the state file. */
export interface FleetPrefs {
  readonly notificationsPaused?: boolean;
  /** Start at login was turned on once at the first run (never forced again). */
  readonly loginDefaulted?: boolean;
  /** Fleet has launched before (the first launch shows the window). */
  readonly launched?: boolean;
}

/** A token as pasted: trimmed, one line, a plausible GitHub token. */
export function cleanToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t.length < 20 || t.length > 255 || !/^[A-Za-z0-9_]+$/.test(t)) return null;
  return t;
}

/** The service. */
export function createFleetService(deps: ServiceDeps): FleetService {
  const now = deps.now ?? Date.now;
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms) as unknown as number);
  const clearT = deps.clearTimeout ?? ((id) => clearTimeout(id));
  const startedAt = now();
  const listeners = new Set<(s: Snapshot) => void>();
  let seen: SeenKeys = new Map();
  let durations: Record<string, number[]> = {};
  let poller: Poller | null = null;
  let client: GitHubClient | null = null;
  let auth: AuthState = "pending";
  let timer: number | null = null;
  let lastPoll = -Infinity;
  /** Failed polls in a row (a good poll resets it): the retry's backoff. */
  let failedPolls = 0;
  let polling: Promise<void> | null = null;
  /** When the poll in flight started, and its generation (a dropped stuck poll's result is ignored). */
  let pollingSince = 0;
  let pollGen = 0;
  let pollWatchdog: number | null = null;
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  let visibleUntil = -Infinity;
  let stopped = false;
  let loading: Promise<void> | null = null;
  /** The log's newest line's time as loaded (before this start): the back-fill starts after it. */
  let logEndAt: number | null = null;
  let backfilling: Promise<number> = Promise.resolve(0);
  let log = new EventLog();
  let tracker: TrackerState = restoreTracker(null, now());
  let prefs: FleetPrefs = {};
  let hooksEnabled = false;
  let hooksVia: "listener" | "spool" = "listener";
  let lastDelivery: number | null = null;
  const hooks = () => hooksState(hooksEnabled, lastDelivery, now());
  /** The agents' snapshot: when its data last changed, and from what. */
  let dataAt: number | null = null;
  let dataSource: "poll" | "hook" | "watch" = "poll";
  /** The scheduler's files: `null` until a watcher is set up, then whether it is watching. */
  let watching: boolean | null = null;
  let watchChangeAt: number | null = null;
  let agentWriting: Promise<void> | null = null;
  let agentDirty = false;
  let heartbeat: number | null = null;
  let journalChain: Promise<void> = Promise.resolve();
  const paused = () => prefs.notificationsPaused === true;
  /** The token in use's kind (never the token): for the wizard's scope check. */
  let currentKind = tokenKind(null);
  let settingsRequested = false;
  /** Run id → who dispatched it through the `ci` server (the run card's owner chip). */
  let ciOwners = new Map<number, CiOwnership>();
  let ciTimer: number | null = null;
  let ciFirst = true;
  const settingsListeners = new Set<(s: FleetSettings, previous: FleetSettings) => void>();
  let settingsLoaded: Promise<void> | null = null;
  const localHealth = () => deps.localHealth ?? deps.localHealthFor?.(activeSettings());
  let history = new HistoryStore();
  let historyLoaded: Promise<void> | null = null;
  let historyTimer: number | null = null;
  let historyWriting: Promise<void> = Promise.resolve();

  const visible = () => now() < visibleUntil;
  /** Now on GitHub's clock (the API's Date headers), for comparisons with GitHub's timestamps. */
  const ghNow = () => now() + (client?.clockOffset() ?? 0);
  const plan = () =>
    pollPlan({
      rate: client?.rate() ?? null,
      visible: visible(),
      publicOnly: auth === "public",
      spentLastHour: client?.spentLastHour() ?? 0,
      now: now(),
      hooks: hooks(),
      activeRuns: poller?.activeRuns ?? 0,
    });
  const interval = () => plan().intervalMs;

  const emptySnapshot = (): Snapshot => ({
    at: now(),
    auth,
    poll: {
      ok: true,
      message: "",
      lastSuccessAt: null,
      intervalMs: interval(),
      backoffUntil: null,
      slow: null,
    },
    rate: null,
    health: { state: "unavailable", checkedAt: null, message: "pool health not read yet" },
    pools: [],
    running: [],
    queued: [],
    finished: [],
    alerts: [],
    summary: { running: 0, queued: 0, severity: "ok", reasons: [] },
    repos: [],
    owners: ownerLogins(),
    setupComplete: activeSettings().setupComplete,
    settingsRequested,
    eventSeq: log.lastSeq,
    notificationsPaused: paused(),
    hooks: { state: hooks(), lastDeliveryAt: lastDelivery, via: hooksVia },
    ...watchField(),
  });

  const watchField = (): Pick<Snapshot, "watch"> =>
    watching === null ? {} : { watch: { on: watching, lastChangeAt: watchChangeAt } };

  const snapshot = (): Snapshot => {
    if (!poller) return emptySnapshot();
    const pl = plan();
    poller.intervalMs = pl.intervalMs;
    poller.hooksLive = hooks() === "live";
    poller.slow = pl.slow;
    poller.auth = auth;
    const base = poller.snapshot();
    return {
      ...base,
      ...(ciOwners.size ? { running: withCi(base.running), queued: withCi(base.queued) } : {}),
      setupComplete: activeSettings().setupComplete,
      settingsRequested,
      eventSeq: log.lastSeq,
      notificationsPaused: paused(),
      hooks: { state: hooks(), lastDeliveryAt: lastDelivery, via: hooksVia },
      ...watchField(),
    };
  };

  /** Runs the `ci` ledger names get their owner and purpose. */
  const withCi = (groups: Snapshot["running"]): Snapshot["running"] =>
    groups.map((g) => ({
      ...g,
      runs: g.runs.map((r) => {
        const o = ciOwners.get(r.id);
        return o ? { ...r, ci: o } : r;
      }),
    }));

  /** Job and run lines of a run an agent dispatched through `ci` carry that agent (`owner`). */
  const withOwners = <T extends { run_id?: number; owner?: string }>(events: readonly T[]): T[] =>
    events.map((e) => {
      const o = e.owner === undefined && e.run_id !== undefined ? ciOwners.get(e.run_id) : null;
      return o ? { ...e, owner: o.owner } : e;
    });

  /** Read the `ci` ledger: new records become events; ownership follows. */
  const readCi = async () => {
    const read = deps.readCiLedger;
    if (!read || stopped) return;
    let recs: CiRecord[];
    try {
      recs = await read();
    } catch {
      recs = [];
    }
    const first = ciFirst;
    ciFirst = false;
    if (recs.length) {
      const next = new Map(ciOwners);
      for (const [id, o] of ownershipOf(recs)) next.set(id, o);
      // Bounded: the newest 2,000 runs.
      ciOwners = new Map([...next].slice(-2000));
      // At startup only what came after the log's newest line (it happened while Fleet was closed).
      const since = first ? logEndAt ?? now() - CI_FRESH_MS : -Infinity;
      const fresh = recs.filter((r) => r.at > since).map(ciEvent);
      if (fresh.length) {
        const added = log.insert(fresh);
        await saveLog();
        await journal(added);
      }
      emit();
    }
    if (!stopped) ciTimer = setT(() => void readCi(), deps.ciLedgerPollMs ?? CI_LEDGER_POLL_MS);
  };

  /** Sample the pool cards into the history (each series at most every 10 s). */
  const sampleHistory = (s: Snapshot) => {
    if (!poller || s.poll.lastSuccessAt === null) return;
    try {
      history.sample(
        now(),
        poolSamples(
          s.pools,
          rowsOf(s.running),
          rowsOf(s.queued),
          ghNow(),
          history.keys().filter((k) => k.startsWith("github:")),
        ),
      );
      scheduleHistorySave();
    } catch {
      // The history's failure is its own.
    }
  };

  const flushHistory = (): Promise<void> => {
    if (historyTimer !== null) clearT(historyTimer);
    historyTimer = null;
    if (!deps.saveHistory || !history.dirty) return historyWriting;
    const save = deps.saveHistory;
    const doc = history.toJSON(now());
    historyWriting = historyWriting.then(() => save(doc)).catch(() => {
      history.dirty = true; // try again at the next save
    });
    return historyWriting;
  };

  const scheduleHistorySave = () => {
    if (!deps.saveHistory || historyTimer !== null || stopped || !history.dirty) return;
    historyTimer = setT(() => {
      historyTimer = null;
      void flushHistory();
    }, HISTORY_SAVE_MS);
  };

  /** Load the history; on the first run, back-fill it from the journal and the webhook spool. */
  const loadHistory = () =>
    historyLoaded ??= (async () => {
      const raw = await deps.loadHistory?.().catch(() => null) ?? null;
      const loaded = HistoryStore.from(raw);
      // Jobs recorded live while it loaded are kept.
      for (const j of history.allJobs()) loaded.jobDone(j, now());
      history = loaded;
      if (loaded.backfilledAt !== null || (!deps.readJournal && !deps.readSpool)) return;
      try {
        const t = now();
        const journal = await deps.readJournal?.().catch(() => []) ?? [];
        const spool = await deps.readSpool?.(t - COARSE_KEEP_MS).catch(() => []) ?? [];
        const slots = new Map(currentPools().map((p) => [p.id, p.slots]));
        backfillHistory(
          history,
          backfillIntervals(journal, spool, t),
          (id) => slots.get(id) ?? null,
          t,
        );
        await flushHistory();
      } catch {
        warn("fleet: history: the back-fill failed; the charts start empty");
      }
    })();

  const emit = () => {
    const s = snapshot();
    sampleHistory(s);
    for (const fn of listeners) {
      try {
        fn(s);
      } catch {
        // A listener's failure is its own.
      }
    }
  };

  const persist = async () => {
    try {
      await deps.save({
        durations: poller?.durations() ?? durations,
        notified: Object.fromEntries(seen),
        prefs,
      });
    } catch {
      // Best effort: the next poll saves again.
    }
  };

  const use = (token: string | null, state: AuthState) => {
    client = createGitHubClient({
      token,
      fetch: deps.fetch,
      now,
      ...(deps.requestTimeoutMs ? { timeoutMs: deps.requestTimeoutMs } : {}),
    });
    if (poller) durations = poller.durations();
    poller = new Poller({
      client,
      auth: state,
      now,
      durations,
      publicOnly: token === null,
      // Read each round, so a settings change takes effect without a new poller.
      localHealth: (v) => localHealth()?.(v) ?? Promise.resolve(v),
      onJobCompleted: (repo, run, job, pool) => {
        const rec = jobRecord(repo, run, job, pool);
        if (rec && history.jobDone(rec, now())) scheduleHistorySave();
      },
      // `history` is replaced once the file loads: read it on each lookup.
      estimates: () => estimatesOf(history),
    });
    currentKind = tokenKind(token);
    auth = state;
    lastPoll = -Infinity;
  };

  /**
   * The gap poll: once deliveries have been quiet for {@linkcode HOOK_GAP_MS}, one poll reconciles
   * (a missed delivery, or a receiver that stopped). `null` when none is due: webhooks off, no
   * delivery yet, or a poll already ran after the gap began.
   */
  const gapPollAt = (): number | null => {
    if (!hooksEnabled || lastDelivery === null) return null;
    const at = lastDelivery + HOOK_GAP_MS;
    return lastPoll < at ? at : null;
  };

  const schedule = () => {
    if (stopped) return;
    if (timer !== null) clearT(timer);
    timer = null;
    if (!poller) return;
    const backoff = client?.backoffUntil() ?? null;
    const pl = plan();
    const retryAt = failedPolls > 0
      ? lastPoll + Math.min(pl.intervalMs, POLL_RETRY_MS * 2 ** (failedPolls - 1))
      : Infinity;
    const due = Math.max(
      Math.min(lastPoll + pl.intervalMs, gapPollAt() ?? Infinity, retryAt),
      backoff ?? 0,
      pl.notBefore ?? 0,
    );
    timer = setT(() => {
      timer = null;
      void pollNow();
    }, Math.max(250, due - now()));
  };

  /** Append newly numbered events to the journal, in order. */
  const journal = (added: readonly FleetEvent[]): Promise<void> => {
    if (!deps.appendJournal || added.length === 0) return journalChain;
    const append = deps.appendJournal;
    journalChain = journalChain.then(() => append(added)).catch(() => {});
    return journalChain;
  };

  const agentSnapshot = (): AgentSnapshot =>
    buildAgentSnapshot({
      now: now(),
      updatedAt: dataAt ?? startedAt,
      source: dataSource,
      snapshot: snapshot(),
      hosts: poller?.hosts() ?? {},
      runs: poller?.knownRuns() ?? [],
      annotations: poller?.annotations ?? new Map(),
      ciOwners,
    });

  /**
   * Log the health transitions this snapshot shows (kind `health`: a problem raised, changed or
   * RECOVERED; lib/health-watch.ts). The first pass after a (re)seed, and every pass before the
   * first good poll, only records. Returns whether it logged anything.
   */
  const recordHealth = async (a: AgentSnapshot): Promise<boolean> => {
    if (a.poll.last_success_at === null && !a.poll.stale) return false;
    const t = now();
    const { next, transitions } = healthTransitions(tracker.health ?? {}, healthProblems(a, t), t);
    const seeded = tracker.healthSeeded === true;
    tracker.health = next;
    tracker.healthSeeded = true;
    if (!seeded || transitions.length === 0) {
      if (!seeded) await saveLog();
      return false;
    }
    const added = log.append(transitions.map((x) => healthEvent(x, t)));
    await saveLog();
    await journal(added);
    return true;
  };

  /** Re-arm the heartbeat: the file is rewritten (`written_at`) at least once a minute. */
  const beat = () => {
    if (!deps.saveAgentSnapshot || stopped) return;
    if (heartbeat !== null) clearT(heartbeat);
    heartbeat = setT(() => {
      heartbeat = null;
      void writeAgent();
    }, AGENT_HEARTBEAT_MS);
  };

  /** Write the agents' snapshot; writes asked for meanwhile coalesce into one more. */
  const writeAgent = (): Promise<void> => {
    const save = deps.saveAgentSnapshot;
    if (!save) return Promise.resolve();
    if (agentWriting) {
      agentDirty = true;
      return agentWriting;
    }
    agentWriting = (async () => {
      do {
        agentDirty = false;
        try {
          const a = agentSnapshot();
          // A health line logged now moves the log's seq: the file then says so.
          const logged = await recordHealth(a).catch(() => false);
          await save(logged ? agentSnapshot() : a);
        } catch {
          // Best effort: the next update or heartbeat writes again.
        }
      } while (agentDirty);
    })().finally(() => {
      agentWriting = null;
      beat();
    });
    return agentWriting;
  };

  /** Diff the poller's state into the event log (after a poll or a webhook). */
  const recordEvents = async (p: Poller) => {
    // A job line the back-fill already logged (at its real time) isn't logged again.
    const added = log.append(
      withOwners(dropLogged(diffObservation(tracker, p.observation()), log.after(0))),
    );
    p.consumeFinished();
    await saveLog();
    await journal(added);
  };

  const notifyAndPersist = async () => {
    const snap = snapshot();
    const opts = { watchdogNotifies: deps.watchdogNotifies?.() === true };
    for (const n of pendingNotifications(snap, seen, startedAt, undefined, opts)) {
      if (paused()) continue; // marked seen all the same: resuming doesn't replay them
      try {
        await deps.notify(n);
      } catch {
        // A notification that can't be posted is dropped, never retried into a duplicate.
      }
    }
    await persist();
  };

  /** Webhook deliveries are applied one at a time, in arrival order. */
  let hookChain: Promise<void> = Promise.resolve();

  const pollNow = (): Promise<void> => {
    if (polling) {
      if (now() - pollingSince < POLL_STUCK_MS) return polling;
      warn(
        `fleet: a poll ran over ${POLL_STUCK_MS / 60_000} min; dropped it and polling again`,
      );
      polling = null;
    }
    if (pollWatchdog !== null) clearT(pollWatchdog);
    pollWatchdog = null;
    if (!poller) return Promise.resolve();
    // Under the rate floor nothing polls until the reset (the runner scheduler needs the budget).
    const nb = plan().notBefore;
    if (nb !== null && now() < nb) {
      emit();
      schedule();
      return Promise.resolve();
    }
    const p = poller;
    const gen = ++pollGen;
    pollingSince = now();
    // Belt and braces: if this poll never settles, the watchdog drops it and polls again.
    pollWatchdog = stopped ? null : setT(() => {
      pollWatchdog = null;
      void pollNow();
    }, POLL_STUCK_MS + 1000);
    const current = (async () => {
      lastPoll = now();
      const r = await p.poll();
      if (gen !== pollGen) return; // dropped as stuck: a newer poll owns the state
      if (p !== poller) return; // the token changed meanwhile
      failedPolls = r.ok || r.authFailed ? 0 : failedPolls + 1;
      if (r.authFailed) {
        auth = "invalid";
        poller = null;
      } else {
        if (r.ok) {
          await recordEvents(p);
          dataAt = now();
          dataSource = "poll";
        }
        await notifyAndPersist();
      }
      await writeAgent();
      emit();
    })().finally(() => {
      if (gen !== pollGen) return;
      if (pollWatchdog !== null) clearT(pollWatchdog);
      pollWatchdog = null;
      polling = null;
      schedule();
    });
    polling = current;
    return current;
  };

  /** The startup settings: the file, else the machine's local config (written), else defaults. */
  const loadSettings = () =>
    settingsLoaded ??= (async () => {
      if (!deps.loadSettings) return;
      const raw = await deps.loadSettings().catch(() => ({
        settingsRaw: null,
        localConfigRaw: null,
      }));
      const st = startupSettings(raw);
      for (const p of st.problems) warn(`fleet: settings: ${p}`);
      applySettings(st.settings);
      if (st.write) {await deps.saveSettings?.(st.settings).catch(() =>
          warn("fleet: settings: not saved")
        );}
    })();

  const loadState = () => loading ??= loadStateOnce();
  const loadStateOnce = async () => {
    const s = await deps.load().catch(() => null);
    if (s) {
      durations = s.durations ?? {};
      seen = new Map(Object.entries(s.notified ?? {}).filter(([, v]) => typeof v === "number"));
      prefs = { ...(s.prefs ?? {}) };
    }
    const l = await deps.loadLog?.().catch(() => null) as
      | { log?: unknown; tracker?: unknown }
      | null;
    log = EventLog.from(l?.log ?? null);
    // The journal outlives a lost or garbled log file: never number below its last line.
    const journaled = await deps.journalLastSeq?.().catch(() => 0) ?? 0;
    if (journaled > log.lastSeq) log = EventLog.from({ ...log.toJSON(), seq: journaled });
    tracker = restoreTracker(l?.tracker ?? null, now());
    const held = log.after(0);
    logEndAt = held.length ? Math.max(...held.map((e) => e.at)) : null;
  };

  /** One back-fill at a time (startup and the spool's discovery may ask together). */
  const backfill = (): Promise<number> => {
    backfilling = backfilling.then(async () => {
      if (!deps.readSpool) return 0;
      await loadState();
      const opts = { since: logEndAt, now: now() };
      const deliveries = await deps.readSpool(backfillFrom(opts)).catch(() => []);
      const lines = withOwners(backfillEvents(deliveries, log.after(0), opts));
      if (lines.length === 0) return 0;
      const added = log.insert(lines);
      await saveLog();
      await journal(added);
      emit();
      return added.length;
    }).catch(() => 0);
    return backfilling;
  };

  const saveLog = async () => {
    try {
      await deps.saveLog?.({ log: log.toJSON(), tracker });
    } catch {
      // Best effort: the next poll saves again.
    }
  };

  const tryGh = async (): Promise<boolean> => {
    const t = await deps.ghToken().catch(() => null);
    if (!t) return false;
    use(t, "gh");
    return true;
  };

  /** Check a token cheaply: `GET /rate_limit` costs no rate limit. */
  const check = async (token: string): Promise<TokenCheck> => {
    const c = createGitHubClient({
      token,
      fetch: deps.fetch,
      now,
      ...(deps.requestTimeoutMs ? { timeoutMs: deps.requestTimeoutMs } : {}),
    });
    try {
      await c.get("/rate_limit");
      return { ok: true };
    } catch (err) {
      const kind = (err as { kind?: string }).kind;
      return {
        ok: false,
        message: kind === "auth"
          ? "GitHub refused that token."
          : "Couldn't reach GitHub to check it.",
      };
    }
  };

  return {
    async start() {
      await loadSettings();
      await loadState();
      await backfill();
      await readCi();
      // In the background: a first-run back-fill reads the whole spool.
      void loadHistory();
      if (!(await tryGh())) {
        const stored = await deps.secrets.get(TOKEN_KEY).catch(() => null);
        if (stored) use(stored, "stored");
        else auth = "needs-token";
      }
      emit();
      if (poller) await pollNow();
      else await writeAgent();
    },
    snapshot,
    visibility(v) {
      const wasVisible = visible();
      visibleUntil = v ? now() + VISIBLE_TTL_MS : -Infinity;
      if (v && !wasVisible) {
        if (now() - lastPoll >= interval()) void pollNow();
        else schedule();
      }
    },
    refresh: () => pollNow(),
    async setToken(raw) {
      const token = cleanToken(raw);
      if (!token) return { ok: false, message: "That doesn't look like a GitHub token." };
      const r = await check(token);
      if (!r.ok) return r;
      await deps.secrets.set(TOKEN_KEY, token);
      use(token, "stored");
      emit();
      void pollNow();
      return { ok: true };
    },
    async retryGh() {
      const ok = await tryGh();
      emit();
      if (ok) void pollNow();
      return ok;
    },
    async clearToken() {
      await deps.secrets.delete(TOKEN_KEY).catch(() => {});
      if (auth === "stored" || auth === "invalid") {
        poller = null;
        client = null;
        auth = "needs-token";
        if (timer !== null) clearT(timer);
        timer = null;
      }
      emit();
    },
    async usePublic() {
      use(null, "public");
      emit();
      await pollNow();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setHooksEnabled(on, how = "listener") {
      hooksEnabled = on;
      hooksVia = how;
      emit();
      schedule();
    },
    hookVerified(at) {
      lastDelivery = at;
    },
    applyHook(d) {
      hookChain = hookChain.then(async () => {
        lastDelivery = Math.max(lastDelivery ?? 0, d.receivedAt);
        // A replay (its newest timestamp over 10 min old on GitHub's clock) changes nothing.
        if (isStaleDelivery(d.event, d.payload, ghNow())) return;
        const p = poller;
        if (!p || !p.applyHook(d)) return;
        await recordEvents(p);
        dataAt = now();
        dataSource = "hook";
        await notifyAndPersist();
        await writeAgent();
        emit();
      }).catch(() => {}).finally(() => {
        // The safety poll's gap timer follows the newest delivery, applied or not.
        schedule();
      });
      return hookChain;
    },
    localStateChanged() {
      // On the hooks' chain: the poller's state is changed by one thing at a time.
      hookChain = hookChain.then(async () => {
        const p = poller;
        if (!p || stopped) return;
        if (!(await p.refreshLocal())) return;
        if (p !== poller) return; // the token changed meanwhile
        await recordEvents(p);
        dataAt = now();
        dataSource = "watch";
        watchChangeAt = dataAt;
        await notifyAndPersist();
        await writeAgent();
        emit();
      }).catch(() => {});
      return hookChain;
    },
    setWatching(on) {
      if (watching === on) return;
      watching = on;
      emit();
    },
    backfill,
    events: (seq) => ({ events: log.after(seq), lastSeq: log.lastSeq }),
    async logAction(e) {
      const added = log.append([{ ...e, at: now(), user: true }]);
      await saveLog();
      await journal(added);
      emit();
    },
    async setNotificationsPaused(v) {
      prefs = { ...prefs, notificationsPaused: v };
      await persist();
      emit();
    },
    get notificationsPaused() {
      return paused();
    },
    prefs: () => prefs,
    async setPrefs(p) {
      prefs = { ...prefs, ...p };
      await persist();
    },
    github: () => (client && poller ? { client, poller, canWrite: auth !== "public" } : null),
    settings: () => activeSettings(),
    settingsReady: () => loadSettings(),
    async saveSettings(raw) {
      const r = validateSettings(raw);
      if (!r.ok) return r;
      const previous = activeSettings();
      try {
        await deps.saveSettings?.(r.settings);
      } catch {
        return { ok: false, errors: ["the settings file couldn't be written"] };
      }
      applySettings(r.settings);
      const watched = (s: FleetSettings) => JSON.stringify([s.owners, s.repos]);
      if (watched(previous) !== watched(r.settings)) poller?.resetRepos();
      for (const fn of settingsListeners) {
        try {
          fn(r.settings, previous);
        } catch {
          // A listener's failure is its own.
        }
      }
      emit();
      if (poller) void pollNow();
      return r;
    },
    onSettings(fn) {
      settingsListeners.add(fn);
      return () => settingsListeners.delete(fn);
    },
    requestSettings() {
      settingsRequested = true;
      emit();
    },
    settingsShown() {
      if (!settingsRequested) return;
      settingsRequested = false;
      emit();
    },
    tokenInfo: () =>
      discoverToken(auth === "public" ? null : client, auth === "public" ? "none" : currentKind),
    async ownerRepos(owner, kind) {
      if (!client) return [];
      return await listOwnerRepos(client, owner, kind).catch(() => []);
    },
    poolDetail: (pool, range) =>
      poolDetail({
        store: history,
        snapshot: snapshot(),
        events: log.after(0),
        pool,
        range,
        now: now(),
      }),
    history: () => history,
    historyReady: () => loadHistory(),
    flushHistory,
    stop() {
      stopped = true;
      if (historyTimer !== null) clearT(historyTimer);
      historyTimer = null;
      if (timer !== null) clearT(timer);
      timer = null;
      if (heartbeat !== null) clearT(heartbeat);
      heartbeat = null;
      if (pollWatchdog !== null) clearT(pollWatchdog);
      pollWatchdog = null;
      if (ciTimer !== null) clearT(ciTimer);
      ciTimer = null;
    },
  };
}
