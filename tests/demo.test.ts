// Demo mode (lib/demo.ts): the launch decision, the fixture's determinism, the fixture through the
// parsers real data goes through, and the whole service run on it (no network, no data folder).

import { assert, assertEquals, assertFalse } from "@std/assert";
import { NOW } from "./helpers.ts";
import {
  DEMO_DRAINING_HOST,
  DEMO_POOLS,
  DEMO_UPGRADE_HOST,
  demoFetch,
  demoFixture,
  demoHealthValue,
  demoMachineFrames,
  demoMachinesDoc,
  demoMachineSeries,
  demoMachinesStream,
  demoPoolState,
  demoServiceDeps,
  demoSettingsDoc,
  launchMode,
} from "../lib/demo.ts";
import { settings, validateSettings } from "../lib/settings.ts";
import { withSettings } from "./fixture-settings.ts";
import { parsePoolHealth } from "../lib/health.ts";
import { drainText, parsePoolState, upgradePending } from "../lib/pool-state.ts";
import { EventLog } from "../lib/events.ts";
import { parseMachinesDoc } from "../lib/machines.ts";
import { asJob, asRun } from "../lib/poller.ts";
import { createFleetService } from "../lib/service.ts";
import { rowsOf } from "../lib/snapshot.ts";

const env = (vars: Record<string, string>) => (name: string) => vars[name];

Deno.test("demo: FLEET_DEMO=1 turns off the token, the network and the data folder; controls dry-run", () => {
  const demo = launchMode(env({ FLEET_DEMO: "1" }));
  assertEquals(demo, {
    demo: true,
    screen: "main",
    dryRun: true,
    network: false,
    needsToken: false,
    writesDataDir: false,
    interactiveSetup: false,
  });
  // Dry-run is forced even when the variable says otherwise.
  assert(launchMode(env({ FLEET_DEMO: "1", FLEET_CONTROLS_DRY_RUN: "0" })).dryRun);
  assertEquals(
    launchMode(env({ FLEET_DEMO: "1", FLEET_DEMO_SCREEN: "machines" })).screen,
    "machines",
  );
  assertEquals(launchMode(env({ FLEET_DEMO: "1", FLEET_DEMO_SCREEN: "x" })).screen, "main");
});

Deno.test("demo: without FLEET_DEMO a launch is a normal one", () => {
  const normal = launchMode(env({}));
  assertFalse(normal.demo);
  assert(normal.network && normal.needsToken && normal.writesDataDir && normal.interactiveSetup);
  assertFalse(normal.dryRun);
  assert(launchMode(env({ FLEET_CONTROLS_DRY_RUN: "1" })).dryRun);
  assertFalse(launchMode(env({ FLEET_DEMO: "true" })).demo, "only 1 turns it on");
  assertEquals(launchMode(env({ FLEET_DEMO_SCREEN: "machines" })).screen, "main");
});

Deno.test("demo: the fixture is the same for the same now, and moves with it", () => {
  const a = JSON.stringify(demoFixture(NOW));
  assertEquals(JSON.stringify(demoFixture(NOW)), a);
  assertEquals(JSON.stringify(demoFixture(NOW + 400)), a, "whole seconds");
  const later = demoFixture(NOW + 60_000);
  assert(JSON.stringify(later) !== a);
  // Relative to now: the same ages.
  const age = (t: number, iso: string) => t - Date.parse(iso);
  assertEquals(
    age(later.now, later.runs[0].run.created_at),
    age(NOW, demoFixture(NOW).runs[0].run.created_at),
  );
  assertEquals(
    JSON.stringify(demoMachinesDoc(demoFixture(NOW))),
    JSON.stringify(demoMachinesDoc(demoFixture(NOW))),
  );
});

Deno.test("demo: the fixture passes the parsers real data goes through", () => {
  const fx = demoFixture(NOW);
  // Settings: valid, set up, webhooks / stream / integrations off.
  const s = validateSettings(demoSettingsDoc());
  assert(s.ok, s.ok ? "" : s.errors.join("; "));
  assert(s.settings.setupComplete);
  assertFalse(s.settings.webhooks.enabled);
  assertFalse(s.settings.stream.enabled);
  assertEquals(s.settings.integrations.runnerScheduler, null);
  assertEquals(s.settings.integrations.machines ?? null, null);
  // Runs and jobs: what the webhook parsers accept too.
  assertEquals(fx.runs.length, 8);
  for (const r of fx.runs) {
    assert(asRun(r.run), `run ${r.run.id}`);
    for (const j of r.jobs) assert(asJob(j), `job ${j.id}`);
  }
  const statuses = new Set(fx.runs.flatMap((r) => r.jobs.map((j) => j.conclusion ?? j.status)));
  for (const st of ["in_progress", "queued", "success", "failure"]) assert(statuses.has(st), st);
  // Pool health and the scheduler's pool state.
  const h = parsePoolHealth(demoHealthValue(fx, NOW), NOW);
  assertEquals(h.state, "ok");
  if (h.state === "ok") assertEquals(Object.keys(h.doc.hosts), DEMO_POOLS.map((p) => p.id));
  const ps = parsePoolState(demoPoolState(fx, NOW));
  assert(ps);
  assertEquals(ps.pools["mac-aarch64"].state, "degraded");
  // One host draining (its pool starts nothing), one with an upgrade pending.
  const linux = ps.pools["linux-amd64"];
  assertEquals(linux.code, "draining");
  assert(linux.state === "blocked" || linux.state === "degraded", linux.state);
  assertEquals(linux.draining?.by, "host");
  assertEquals(linux.hostState?.id, DEMO_DRAINING_HOST);
  assertEquals(
    drainText(linux),
    `host ${DEMO_DRAINING_HOST} draining: kernel upgrade (fleet-demo)`,
  );
  assertEquals(ps.pools["win-amd64"].state, "healthy");
  assertEquals(ps.pools["win-amd64"].hostState?.id, DEMO_UPGRADE_HOST);
  assert(upgradePending(ps.hosts[DEMO_UPGRADE_HOST]));
  assertFalse(upgradePending(ps.hosts[DEMO_DRAINING_HOST]));
  assertEquals(ps.hosts["build-mac-1"].draining, null);
  assertEquals(demoPoolState(fx, NOW), demoPoolState(demoFixture(NOW), NOW), "deterministic");
  assertEquals(ps.pools["mac-aarch64"].blockedJobs.length, 2);
  // The event log.
  const log = EventLog.from(fx.log);
  assertEquals(log.after(0).length, fx.log.events.length);
  assertEquals(log.lastSeq, fx.log.events.length);
  // Machines: the document, the stream's frames and a history.
  assertEquals(parseMachinesDoc(demoMachinesDoc(fx))?.machines.length, 3);
  assertEquals(demoMachineFrames(fx).length, 5); // machines, 3 sample batches, alerts
  const view = demoMachinesStream(fx).view();
  assert(view.configured && view.connected);
  assertEquals(view.machines.length, 3);
  // The last 15 minutes every 30 s, and the document's reading now.
  assert(Object.values(view.trails).every((t) => t.t.length === 31));
  assertEquals(demoMachineSeries(fx, "build-mac-1", "1h")?.t.length, 60);
  assertEquals(demoMachineSeries(fx, "nope", "1h"), null);
});

Deno.test("demo: nothing in the fixture names a real setup", () => {
  const fx = demoFixture(NOW);
  const text = JSON.stringify([
    fx,
    demoHealthValue(fx, NOW),
    demoPoolState(fx, NOW),
    demoMachinesDoc(fx),
    demoSettingsDoc(),
  ]);
  for (const r of fx.repos) assert(r.full_name.startsWith("acme/"), r.full_name);
  for (const r of fx.runners) assert(r.name.startsWith("acme-"), r.name);
  assertFalse(/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text), "no IP address");
  assertFalse(/\/Users\/|\/home\/|~\//.test(text), "no home folder");
  // Only the made-up org's URLs.
  for (const m of text.matchAll(/https:\/\/github\.com\/([\w.-]+)\//g)) assertEquals(m[1], "acme");
});

Deno.test("demo: the fetch answers only GitHub's API, only reads, with ETags", async () => {
  const f = demoFetch(demoFixture(NOW), () => NOW);
  const r = await f("https://api.github.com/orgs/acme/repos?per_page=100&type=all");
  assertEquals(r.status, 200);
  const etag = r.headers.get("etag")!;
  await r.body?.cancel();
  const again = await f("https://api.github.com/orgs/acme/repos?per_page=100&type=all", {
    headers: { "if-none-match": etag },
  });
  assertEquals(again.status, 304);
  const post = await f("https://api.github.com/repos/acme/web/actions/runs/1/cancel", {
    method: "POST",
  });
  assertEquals(post.status, 422);
  await post.body?.cancel();
  const other = await f("https://example.com/x");
  assertEquals(other.status, 404);
  await other.body?.cancel();
});

Deno.test("demo: the service runs on the fixture: no token, every request answered, the views filled", async () => {
  await withSettings(settings(), async () => {
    const fx = demoFixture(NOW);
    const deps = demoServiceDeps(fx, () => NOW);
    const seen: { url: string; status: number }[] = [];
    const inner = deps.fetch!;
    const svc = createFleetService({
      ...deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const res = await inner(input, init);
        seen.push({ url: String(input), status: res.status });
        return res;
      }) as typeof fetch,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    try {
      await svc.start();
      const snap = svc.snapshot();
      assertEquals(snap.auth, "gh");
      assert(snap.setupComplete);
      assert(snap.poll.ok, snap.poll.message);
      assertEquals(snap.owners, ["acme"]);
      assertEquals(snap.hooks.state, "off");
      // Every request went to GitHub's API (the fake) and was answered.
      assert(seen.length > 10);
      for (const s of seen) {
        assert(s.url.startsWith("https://api.github.com/"), s.url);
        assert(s.status === 200 || s.status === 304, `${s.url}: ${s.status}`);
      }
      // The lanes, the pools and recently finished.
      assertEquals(snap.running.map((g) => g.repo).sort(), ["acme/api", "acme/mobile", "acme/web"]);
      const running = rowsOf(snap.running);
      const queued = rowsOf(snap.queued);
      assert(
        running.some((r) => r.target === "pool") && running.some((r) => r.target === "github"),
      );
      assert(queued.length >= 4);
      const mac = snap.pools.find((p) => p.id === "mac-aarch64")!;
      assertEquals([mac.state, mac.busy, mac.slots, mac.start?.state], ["busy", 2, 2, "degraded"]);
      // The draining host's pool has a free slot: blocked, its start carrying the host's drain.
      const linux = snap.pools.find((p) => p.id === "linux-amd64")!;
      assertEquals([linux.state, linux.start?.code], ["blocked", "draining"]);
      assertEquals(linux.start?.hostState?.draining?.reason, "kernel upgrade");
      assertEquals(snap.pools.find((p) => p.id === "win-amd64")?.state, "ok");
      assert(snap.finished.some((f) => f.conclusion === "failure" && f.name === "unit"));
      assert(snap.finished.some((f) => f.conclusion === "success"));
      // The seeded event log, and the failed step in it.
      const events = svc.events(0).events;
      assert(events.length >= 10);
      assert(events.some((e) => e.text.includes('at step "Run unit tests"')));
    } finally {
      svc.stop();
    }
  });
});
