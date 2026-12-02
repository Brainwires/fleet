// A running job's estimate (the window's `/ ~2h`, the over-usual warning, `estimate_s` for agents),
// from the usage history's per-job successful lengths (lib/history.ts `lengths`): the median length of the last
// successful runs of the same job (repo, workflow, name) on the same pool, else of the same job on
// any pool. Pure: the index is built once per history revision and every lookup is a map read, so
// rendering each second costs nothing.

import { median } from "./classify.ts";
import type { HistoryStore, LengthRecord } from "./history.ts";

/** Successful runs an estimate is the median of (the newest). */
export const ESTIMATE_SAMPLES = 10;
/** Successful runs needed before an estimate is given (fewer: nothing, not a guess). */
export const ESTIMATE_MIN_SAMPLES = 2;

/**
 * A job name as matrix jobs appear in GitHub's API (`cli / x86_64-apple-darwin`,
 * `build (ubuntu, 22)`): whitespace trimmed and collapsed, case folded, so the same job compares
 * equal however its name was spaced.
 */
export function normaliseJobName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

const jobKey = (repo: string, workflow: string, name: string) =>
  `${repo.toLowerCase()}\u0000${workflow}\u0000${normaliseJobName(name)}`;
const poolKey = (repo: string, workflow: string, name: string, pool: string) =>
  `${jobKey(repo, workflow, name)}\u0000${pool}`;

/** The precomputed estimates of a set of finished jobs. */
export class JobEstimates {
  readonly #byPool = new Map<string, number>();
  readonly #byJob = new Map<string, number>();

  /** Index `records` (any order; only successful runs with a start count). */
  constructor(records: Iterable<LengthRecord>) {
    const pool = new Map<string, LengthRecord[]>();
    const job = new Map<string, LengthRecord[]>();
    for (const r of records) {
      if (r.conclusion !== "success" || r.started === null || r.completed < r.started) continue;
      const pk = poolKey(r.repo, r.workflow, r.name, r.pool);
      const jk = jobKey(r.repo, r.workflow, r.name);
      (pool.get(pk) ?? pool.set(pk, []).get(pk)!).push(r);
      (job.get(jk) ?? job.set(jk, []).get(jk)!).push(r);
    }
    const fill = (from: Map<string, LengthRecord[]>, into: Map<string, number>) => {
      for (const [k, list] of from) {
        if (list.length < ESTIMATE_MIN_SAMPLES) continue;
        const recent = list.sort((a, b) => a.completed - b.completed).slice(-ESTIMATE_SAMPLES);
        const m = median(recent.map((r) => r.completed - r.started!));
        if (m !== null && m > 0) into.set(k, m);
      }
    };
    fill(pool, this.#byPool);
    fill(job, this.#byJob);
  }

  /**
   * The estimate (ms) of a job: its median on `pool`, else on any pool; `null` without enough
   * history (the caller's own fallback, or nothing).
   */
  estimate(repo: string, workflow: string, name: string, pool?: string | null): number | null {
    if (pool) {
      const p = this.#byPool.get(poolKey(repo, workflow, name, pool));
      if (p !== undefined) return p;
    }
    return this.#byJob.get(jobKey(repo, workflow, name)) ?? null;
  }
}

const cache = new WeakMap<HistoryStore, { revision: number; index: JobEstimates }>();

/** The estimates of a history store, rebuilt only when its job records changed. */
export function estimatesOf(store: HistoryStore): JobEstimates {
  const hit = cache.get(store);
  if (hit && hit.revision === store.revision) return hit.index;
  // The per-job lengths (lib/history.ts LENGTHS_PER_JOB), which outlive the per-pool records.
  const index = new JobEstimates(store.lengthRecords());
  cache.set(store, { revision: store.revision, index });
  return index;
}
