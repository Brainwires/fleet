// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// `fleet-agent run`'s loop: one tick a second. A sample is taken every SAMPLE_INTERVAL_S in the
// background (macOS' `top` takes about a second, so sampling never waits on a push and a push never
// waits on a sample), the pusher pushes when due (its interval after a success, its backoff after a
// failure), and the agent info is read again every 10 min (sent when it changed). When the hub
// answers `revoked` / `unknown_agent` the agent stops pushing and idles instead of exiting (so a
// service manager doesn't restart it against the hub in a loop); it reads its state file again
// every minute and resumes as soon as a new `join` rewrote it. Everything is injected: tests drive
// the loop with a fake clock and a `sleep` that returns at once.

import { SAMPLE_INTERVAL_S } from "../shared/protocol.ts";
import { Pusher } from "./client.ts";
import type { Prober } from "./probes/common.ts";
import type { AgentState, AgentStatus, EnrolledAgentState } from "./state.ts";

export interface RunDeps {
  prober: Prober;
  /** The state file now: the state, an error message, or null when there is none. */
  loadState(): Promise<AgentState | string | null>;
  saveStatus(s: AgentStatus): Promise<void>;
  fetch: typeof fetch;
  now(): number;
  random(): number;
  log(message: string): void;
  /** A pause that returns early when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  signal: AbortSignal;
}

export const TICK_MS = 1_000;
export const INFO_EVERY_MS = 600_000;
export const STATE_RECHECK_MS = 60_000;

function stateChanged(a: EnrolledAgentState, b: EnrolledAgentState): boolean {
  return a.privateKey !== b.privateKey ||
    a.hub !== b.hub ||
    a.allowHttp !== b.allowHttp ||
    a.agentId !== b.agentId;
}

/** Runs until `signal` aborts; the reason it ended (an error message, or "stopped"). */
export async function runAgent(d: RunDeps): Promise<string> {
  const first = await d.loadState();
  if (first === null) return "no state: run `fleet-agent join` first";
  if (typeof first === "string") return first;
  if (!first.enrolled) return "the last join didn't finish: run `fleet-agent join` again";

  let state: EnrolledAgentState = first;
  let pusher: Pusher;
  const status = (): AgentStatus => ({
    agentId: state.agentId,
    hub: state.hub,
    updatedAt: d.now(),
    lastPush: pusher.lastPush,
    buffered: pusher.buffer.size,
    stopped: pusher.stopped,
  });
  const save = () =>
    d.saveStatus(status()).catch((e) => d.log(`can't write the status file: ${e.message}`));
  const newPusher = (s: EnrolledAgentState) =>
    new Pusher(s, {
      fetch: d.fetch,
      now: d.now,
      random: d.random,
      log: d.log,
      onStatus: () => void save(),
    });
  pusher = newPusher(state);
  d.log(`fleet-agent ${state.agentId} pushing to ${state.hub}`);
  await save();

  let nextSampleAt = d.now();
  let nextInfoAt = d.now();
  let nextStateCheck = d.now() + STATE_RECHECK_MS;
  let sampling: Promise<void> | null = null;

  while (!d.signal.aborted) {
    const now = d.now();
    if (now >= nextStateCheck) {
      nextStateCheck = now + STATE_RECHECK_MS;
      const s = await d.loadState();
      if (s && typeof s !== "string" && s.enrolled && stateChanged(state, s)) {
        state = s;
        pusher = newPusher(state);
        nextInfoAt = now;
        nextSampleAt = now;
        d.log(`joined again as ${state.agentId}: pushing to ${state.hub}`);
        await save();
      }
    }
    if (!pusher.stopped) {
      if (now >= nextInfoAt) {
        nextInfoAt = now + INFO_EVERY_MS;
        pusher.setInfo(await d.prober.info());
      }
      if (now >= nextSampleAt && !sampling) {
        // Keep the cadence: the next one 10 s after this one was due, not after it finished.
        nextSampleAt += SAMPLE_INTERVAL_S * 1000;
        if (nextSampleAt <= now) nextSampleAt = now + SAMPLE_INTERVAL_S * 1000;
        const p = pusher;
        sampling = d.prober.sample().then((s) => {
          if (p === pusher && !p.stopped) p.add(s);
        }).catch((e) => d.log(`sample failed: ${e.message}`)).finally(() => {
          sampling = null;
        });
      }
      await pusher.tick();
    }
    await d.sleep(TICK_MS, d.signal);
  }
  await sampling;
  d.prober.close();
  await save();
  return "stopped";
}
