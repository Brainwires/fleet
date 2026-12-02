// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// The runners API transport (lib/runners-api.ts; docs/contracts/runners-api.md): a fake runners
// service on 127.0.0.1 (an ephemeral port) answers pause / resume, the runner settings (a stale
// generation is 409, shown as the helper's exit 3), routing preview and apply, the pool state and
// launcher logs; every request carries the bearer token and the actor, never Fleet's stdin token.
// A stub fetch covers the timeout; the settings accept `integrations.runners`.

import "./fixture-settings.ts";
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import {
  ACTOR_HEADER,
  API_ERRORS,
  apiRunner,
  createRunnersClient,
  errorForExit,
  exitCodeFor,
  fetchLauncherLogs,
  fetchPoolState,
  fetchRunnerLog,
  parseArgv,
  poolStartsReader,
  readRunnersToken,
  type RunnersClient,
  toJsonRun,
} from "../lib/runners-api.ts";
import { runPoolControl } from "../lib/control-runner.ts";
import { type ConfigDeps, runConfigApply } from "../lib/config-runner.ts";
import { configApiRequest, exitText } from "../lib/runner-config.ts";
import {
  routingApiRequest,
  routingCheck,
  type RoutingDeps,
  runRoutingApply,
} from "../lib/routing-runner.ts";
import { DEFAULT_SETTINGS, validateSettings } from "../lib/settings.ts";

const TOKEN = "T".repeat(40);
const GEN = "a".repeat(64);
const GEN2 = "b".repeat(64);
const FIX = new URL("./fixtures/contracts/", import.meta.url);
const fixture = async (path: string) => JSON.parse(await Deno.readTextFile(new URL(path, FIX)));

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  actor: string | null;
  body: unknown;
}

type Answer = { status?: number; body: unknown };

/** A fake runners service on 127.0.0.1:0: `routes` by "METHOD /path", every request recorded. */
function fakeService(routes: Record<string, Answer | ((body: unknown) => Answer)>) {
  const seen: Seen[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    async (req) => {
      const u = new URL(req.url);
      const text = await req.text();
      const body = text ? JSON.parse(text) : null;
      seen.push({
        method: req.method,
        path: u.pathname + u.search,
        auth: req.headers.get("authorization"),
        actor: req.headers.get(ACTOR_HEADER),
        body,
      });
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 });
      }
      const r = routes[`${req.method} ${u.pathname + u.search}`];
      if (!r) {
        return Response.json({ error: { code: "not_found", message: "no such route" } }, {
          status: 404,
        });
      }
      const a = typeof r === "function" ? r(body) : r;
      return Response.json(a.body, { status: a.status ?? 200 });
    },
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  const client = createRunnersClient({ url, token: () => Promise.resolve({ token: TOKEN }) });
  return { seen, client, url, close: () => server.shutdown() };
}

function dialogs(answer = 0) {
  const asked: string[] = [];
  const logged: string[] = [];
  return {
    asked,
    logged,
    confirm: (o: { message: string; detail?: string }) => {
      asked.push(`${o.message}\n${o.detail ?? ""}`);
      return Promise.resolve(answer);
    },
    log: (e: { text: string }) => {
      logged.push(e.text);
      return Promise.resolve();
    },
  };
}

// ---- pool controls ----

Deno.test("runners API: pause and resume go to the service with the token and the actor", async () => {
  const svc = await fakeService({
    "POST /api/v1/pools/win-amd64/pause": {
      body: { ok: true, message: "pool win-amd64 paused for 60 s", seconds: 60 },
    },
    "POST /api/v1/pools/win-amd64/resume": {
      body: { ok: true, changed: true, message: "pool win-amd64 resumed" },
    },
  });
  try {
    const d = dialogs();
    const deps = {
      github: () => null,
      confirm: d.confirm,
      log: d.log,
      runners: svc.client,
      actor: "fleet-jo",
    };
    const r = await runPoolControl(deps, {
      kind: "pause",
      pool: "win-amd64",
      seconds: 60,
      reason: "disk swap",
    });
    assert(r.ok, r.message);
    assertStringIncludes(r.message, "pool win-amd64 paused for 60 s");
    assertStringIncludes(d.asked[0], "Pause pool win-amd64 for 60 s?");
    assertEquals(svc.seen[0], {
      method: "POST",
      path: "/api/v1/pools/win-amd64/pause",
      auth: `Bearer ${TOKEN}`,
      actor: "fleet-jo",
      body: { seconds: 60, reason: "fleet: disk swap" },
    });
    assertStringIncludes(d.logged[0], "pause pool: done (pool win-amd64 paused for 60 s)");
    const back = await runPoolControl(deps, { kind: "resume", pool: "win-amd64" });
    assert(back.ok, back.message);
    assertEquals(svc.seen[1].path, "/api/v1/pools/win-amd64/resume");
    assertEquals(svc.seen[1].body, {});
    // The API has no restart or watchdog pass: refused before any dialog or request.
    const n = d.asked.length;
    assertFalse((await runPoolControl(deps, { kind: "restart-scheduler" })).ok);
    assertFalse((await runPoolControl(deps, { kind: "watchdog-pass" })).ok);
    assertFalse((await runPoolControl(deps, { kind: "pause", pool: "all", seconds: 60 })).ok);
    assertFalse(
      (await runPoolControl(deps, { kind: "pause", pool: "win-amd64", seconds: 999 })).ok,
    );
    assertEquals(d.asked.length, n);
    assertEquals(svc.seen.length, 2);
    // Dismissed: nothing sent.
    await runPoolControl({ ...deps, confirm: () => Promise.resolve(1) }, {
      kind: "resume",
      pool: "win-amd64",
    });
    assertEquals(svc.seen.length, 2);
  } finally {
    await svc.close();
  }
});

Deno.test("runners API: a refused pause shows the helper's exit code for the error", async () => {
  const svc = await fakeService({
    "POST /api/v1/pools/win-amd64/pause": {
      status: 423,
      body: { error: { code: "locked", message: "a deploy holds the lock" } },
    },
  });
  try {
    const d = dialogs();
    const r = await runPoolControl(
      { github: () => null, confirm: d.confirm, log: d.log, runners: svc.client },
      { kind: "pause", pool: "win-amd64", seconds: 120 },
    );
    assertFalse(r.ok);
    assertEquals(r.message, "Pause pool failed (exit 8). a deploy holds the lock");
    assertStringIncludes(d.logged[0], "pause pool: locked (exit 8)");
    assertEquals(svc.seen[0].actor, "fleet", "the default actor");
  } finally {
    await svc.close();
  }
});

// ---- runner settings ----

const SCHEMA = JSON.parse(
  await Deno.readTextFile(new URL("./fixtures/runner-config-schema.json", import.meta.url)),
);
const VALUES = {
  SLOTS_GPU_A: "2",
  MIN_DISK_GB_GPU_A: "30",
  POOL_DISABLED_GPU_A: "0",
  RACK_SLOTS: "3",
  RACK_MEM_MB: "3000",
  PAUSE_SECONDS: "180",
};

function configDeps(client: RunnersClient, d = dialogs()): ConfigDeps {
  return {
    run: apiRunner(client, configApiRequest),
    token: () => "runners-api",
    confirm: d.confirm,
    log: d.log,
    actor: "fleet-jo",
  };
}

function configRoutes(apply: Answer) {
  return {
    "GET /api/v1/config/schema": { body: SCHEMA },
    "GET /api/v1/config/show": {
      body: { ok: true, generation: GEN, values: VALUES, warnings: [] },
    },
    "POST /api/v1/config/check": { body: { ok: true, errors: [], warnings: [] } },
    "POST /api/v1/config/apply": apply,
  };
}

const CHANGE = { generation: GEN, changes: [{ key: "PAUSE_SECONDS", from: "180", to: "240" }] };

Deno.test("runners API: a settings change is checked, confirmed, then applied with the generation", async () => {
  const svc = await fakeService(configRoutes({
    body: { ok: true, id: "cfg-20261118-100000-abcd", accepted: true, state: "verifying" },
  }));
  try {
    const r = await runConfigApply(configDeps(svc.client), CHANGE);
    assert(r.ok, r.message);
    assertEquals(r.id, "cfg-20261118-100000-abcd");
    assertEquals(svc.seen.map((s) => `${s.method} ${s.path}`), [
      "GET /api/v1/config/schema",
      "GET /api/v1/config/show",
      "GET /api/v1/config/schema",
      "POST /api/v1/config/check",
      "POST /api/v1/config/apply",
    ]);
    assertEquals(svc.seen[3].body, { set: { PAUSE_SECONDS: "240" } });
    const apply = svc.seen[4];
    assertEquals(apply.body, { generation: GEN, set: { PAUSE_SECONDS: "240" } });
    assertEquals(apply.actor, "fleet-jo");
    for (const s of svc.seen) {
      assertEquals(s.auth, `Bearer ${TOKEN}`);
      assertFalse(JSON.stringify(s.body ?? "").includes("runners-api"), "no stdin token sent");
    }
  } finally {
    await svc.close();
  }
});

Deno.test("runners API: a stale generation is 409, shown as the helper's exit 3", async () => {
  const svc = await fakeService(configRoutes({
    status: 409,
    body: {
      error: {
        code: "stale_generation",
        message: "the settings changed since they were read",
        details: { generation: GEN2 },
      },
    },
  }));
  try {
    const d = dialogs();
    const r = await runConfigApply(configDeps(svc.client, d), CHANGE);
    assertFalse(r.ok);
    assertEquals(r.message, `${exitText(3)}: the settings changed since they were read`);
    assertStringIncludes(
      d.logged.at(-1)!,
      "runner settings refused: refused: the settings changed",
    );
  } finally {
    await svc.close();
  }
});

// ---- routing ----

const RULES = {
  version: 1,
  classes: [{ id: "linux", match: { labels: ["example-linux-amd64"] }, order: ["linux-amd64"] }],
};
const PREVIEW = {
  ok: true,
  errors: [],
  warnings: [],
  classes: [{ class: "linux", title: "Linux", next: "linux-amd64", github: false, candidates: [] }],
};

Deno.test("runners API: routing preview and apply (dry run, the dialog, then the save)", async () => {
  const svc = await fakeService({
    "POST /api/v1/routing/preview": { body: PREVIEW },
    "POST /api/v1/routing/apply": (body) =>
      (body as { dry_run?: boolean }).dry_run
        ? { body: { ok: true, dry_run: true, changed: true, summary: "linux: order linux-amd64" } }
        : {
          body: { ok: true, accepted: true, id: "rt-20261118-100000-abcd", generation: GEN2 },
        },
  });
  try {
    const d = dialogs();
    const deps: RoutingDeps = {
      run: apiRunner(svc.client, routingApiRequest),
      token: () => "runners-api",
      confirm: d.confirm,
      log: d.log,
      actor: "fleet-jo",
    };
    const p = await routingCheck(deps, { draft: RULES });
    assert(p.ok);
    assertEquals(p.classes[0].next, "linux-amd64");
    assertEquals(svc.seen[0].body, { rules: RULES });
    const r = await runRoutingApply(deps, { generation: GEN, draft: RULES });
    assert(r.ok, r.message);
    assertEquals(r.id, "rt-20261118-100000-abcd");
    assertEquals(r.generation, GEN2);
    assertStringIncludes(d.asked[0], "Save the routing rules? linux: order linux-amd64.");
    assertStringIncludes(d.asked[0], "Linux → linux-amd64");
    const applies = svc.seen.filter((s) => s.path === "/api/v1/routing/apply");
    assertEquals(applies.map((s) => s.body), [
      { generation: GEN, rules: RULES, dry_run: true },
      { generation: GEN, rules: RULES },
    ]);
    assertEquals(applies.map((s) => s.actor), ["fleet-jo", "fleet-jo"]);
  } finally {
    await svc.close();
  }
});

Deno.test("runners API: the routing argv translation (token line dropped, verbs mapped)", () => {
  const body = JSON.stringify(RULES);
  assertEquals(routingApiRequest(["--show"]), { method: "GET", path: "/api/v1/routing" });
  assertEquals(routingApiRequest(["--schema"]), { method: "GET", path: "/api/v1/routing/schema" });
  assertEquals(routingApiRequest(["--history", "--limit", "20"]), {
    method: "GET",
    path: "/api/v1/routing/history?limit=20",
  });
  assertEquals(routingApiRequest(["--preview", "--live"]), {
    method: "POST",
    path: "/api/v1/routing/preview",
    body: { live: true },
  });
  assertEquals(
    routingApiRequest(
      ["--apply", "--generation", GEN, "--actor", "fleet-jo", "--token-stdin"],
      `secret-token\n${body}`,
    ),
    {
      method: "POST",
      path: "/api/v1/routing/apply",
      body: { generation: GEN, rules: RULES },
      actor: "fleet-jo",
    },
  );
  assertEquals(routingApiRequest(["--apply", "--generation", "nope"], body), null);
  assertEquals(routingApiRequest(["--published"]), null);
  assertEquals(routingApiRequest(["--preview"], "not json"), null);
});

Deno.test("runners API: the settings argv translation", () => {
  assertEquals(configApiRequest(["--status", "cfg-20261118-100000-abcd"]), {
    method: "GET",
    path: "/api/v1/config/status/cfg-20261118-100000-abcd",
  });
  assertEquals(configApiRequest(["--status", "../x"]), null);
  assertEquals(configApiRequest(["--history", "--limit", "20"]), {
    method: "GET",
    path: "/api/v1/config/history?limit=20",
  });
  assertEquals(
    configApiRequest([
      "--revert",
      "cfg-20261118-100000-abcd",
      "--token-stdin",
      "--generation",
      GEN,
      "--actor",
      "fleet-jo",
    ], "secret\n"),
    {
      method: "POST",
      path: "/api/v1/config/revert",
      body: { id: "cfg-20261118-100000-abcd", generation: GEN },
      actor: "fleet-jo",
    },
  );
  assertEquals(configApiRequest(["--check", "--set", "A=1", "--set", "A=2"]), null, "set twice");
  assertEquals(parseArgv(["--apply", "--generation"]), null);
});

// ---- pool state and logs ----

Deno.test("runners API: the pool state is read from GET /api/v1/state", async () => {
  const doc = await fixture("pool-state.v1/valid/full.json");
  const svc = await fakeService({ "GET /api/v1/state": { body: doc } });
  try {
    const state = await fetchPoolState(svc.client);
    assert(state);
    assertEquals(state.checkedAt, doc.checked_at * 1000);
    assertEquals(state.pools["linux-amd64"].code, "ram");
    assertEquals(state.pools["linux-amd64"].blockedJobs[0].jobId, 2001);
    const starts = await poolStartsReader(svc.client)(doc.checked_at * 1000 + 1000);
    assertEquals(Object.keys(starts).sort(), ["linux-amd64", "mac-aarch64", "win-amd64"]);
    // Ten minutes later the document is stale: no start states.
    assertEquals(await poolStartsReader(svc.client)(doc.checked_at * 1000 + 600_000), {});
    assertEquals(svc.seen[0].auth, `Bearer ${TOKEN}`);
  } finally {
    await svc.close();
  }
});

Deno.test("runners API: launcher logs are listed and read through the API", async () => {
  const list = await fixture("runners-api.v1/logListResponse/valid/basic.json");
  const view = await fixture("runners-api.v1/logViewResponse/valid/tail.json");
  const svc = await fakeService({
    "GET /api/v1/logs/linux-amd64": { body: list },
    "GET /api/v1/logs/linux-amd64/1/1795000000?after=10": {
      body: { ...view, lines: [...view.lines, "token ghp_abcdefghijklmnopqrstuvwxyz0123456789"] },
    },
  });
  try {
    const logs = await fetchLauncherLogs(svc.client, "linux-amd64");
    assertEquals(logs?.map((l) => l.file), [
      "linux-amd64-1-1795000000.log",
      "linux-amd64-2-1794990000.log",
    ]);
    assertEquals(logs?.[0].rc, 0);
    assertEquals(logs?.[0].startedAt, 1795000000_000);
    const v = await fetchRunnerLog(svc.client, "linux-amd64", "linux-amd64-1-1795000000.log", {
      after: 10,
    });
    assert(v);
    assertEquals(v.kind, "runner");
    assertEquals(v.lines.length, 3);
    assertFalse(v.lines.join("\n").includes("ghp_abcdef"), "redacted again on Fleet's side");
    // A name that isn't the pool's never reaches the service.
    assertEquals(await fetchRunnerLog(svc.client, "linux-amd64", "../../etc/passwd"), null);
    assertEquals(
      await fetchRunnerLog(svc.client, "mac-aarch64", "linux-amd64-1-1795000000.log"),
      null,
    );
    assertEquals(svc.seen.length, 2);
  } finally {
    await svc.close();
  }
});

// ---- the client ----

Deno.test("runners API: a wrong token is 401, shown as the helper's caller refusal (exit 9)", async () => {
  const svc = await fakeService({});
  try {
    const bad = createRunnersClient({
      url: svc.url,
      token: () => Promise.resolve({ token: "W".repeat(40) }),
    });
    const r = await bad.request({ method: "GET", path: "/api/v1/state" });
    assertEquals(r.status, 401);
    assertEquals(r.error?.code, "unauthorized");
    assertEquals(toJsonRun(r).code, 9);
    assertEquals(await fetchPoolState(bad), null);
  } finally {
    await svc.close();
  }
});

Deno.test("runners API: no answer in time is a timeout (exit -1, the helper's 'could not start')", async () => {
  const hanging =
    ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
  const client = createRunnersClient({
    url: "http://127.0.0.1:9",
    token: () => Promise.resolve({ token: TOKEN }),
    fetch: hanging,
    timeoutMs: 50,
  });
  const r = await client.request({ method: "GET", path: "/api/v1/state" });
  assertEquals(r.status, 0);
  assertEquals(r.error?.code, "timeout");
  const run = toJsonRun(r);
  assertEquals(run.code, -1);
  assertStringIncludes(run.err, "didn't answer in 50 ms");
});

Deno.test("runners API: no token, no request (and the token never shows in a message)", async () => {
  let called = 0;
  const client = createRunnersClient({
    url: "http://127.0.0.1:9",
    token: () => Promise.resolve({ error: "The runners service's token file can't be read." }),
    fetch: (() => {
      called++;
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch,
  });
  const r = await client.request({ method: "GET", path: "/api/v1/state" });
  assertEquals(r.error?.code, "no_token");
  assertEquals(called, 0);
  const i = { url: "http://127.0.0.1:3800", tokenFile: "~/runners.token" };
  assertEquals(await readRunnersToken(i, "/home/jo", () => Promise.resolve(` ${TOKEN}\n`)), {
    token: TOKEN,
  });
  const short = await readRunnersToken(i, "/home/jo", () => Promise.resolve("abc"));
  assert("error" in short);
  assertFalse(short.error.includes("abc"));
  assert("error" in await readRunnersToken(i, null, () => Promise.resolve(TOKEN)), "no home");
});

Deno.test("runners API: error codes map 1:1 to the helpers' exit codes", () => {
  assertEquals(
    Object.fromEntries(API_ERRORS.map((e) => [e.code, [e.status, e.exit]])),
    {
      invalid: [400, 2],
      unauthorized: [401, 9],
      caller_refused: [403, 9],
      not_found: [404, 2],
      stale_generation: [409, 3],
      locked: [423, 8],
      internal: [500, 1],
      rollback_failed: [500, 7],
      rolled_back: [502, 6],
    },
  );
  for (const exit of [1, 2, 3, 6, 7, 8, 9]) {
    const e = errorForExit(exit)!;
    assertEquals(exitCodeFor(e.code, e.status), exit, `exit ${exit}`);
  }
  assertEquals(errorForExit(0), null);
  assertEquals(exitCodeFor("something_new", 409), 3, "an unknown code falls back to its status");
  assertEquals(exitCodeFor("something_new", 418), 1);
  const run = toJsonRun({
    status: 400,
    json: null,
    error: {
      code: "invalid",
      message: "not valid",
      details: { errors: [{ message: "X: 1 to 4" }] },
    },
  });
  assertEquals(run, {
    code: 2,
    json: { errors: [{ message: "X: 1 to 4" }], ok: false, error: "invalid", message: "not valid" },
    err: "not valid",
  });
});

// ---- settings ----

Deno.test("runners API: settings accept integrations.runners (additive; v1)", () => {
  const ok = validateSettings({
    ...DEFAULT_SETTINGS,
    integrations: {
      runnerScheduler: null,
      runners: { url: "http://127.0.0.1:3800/", tokenFile: "~/.config/runners/admin.token" },
    },
  });
  assert(ok.ok);
  assertEquals(ok.settings.v, 1);
  assertEquals(ok.settings.integrations.runners, {
    url: "http://127.0.0.1:3800",
    tokenFile: "~/.config/runners/admin.token",
  });
  const none = validateSettings(DEFAULT_SETTINGS);
  assert(none.ok);
  assertEquals(none.settings.integrations, { runnerScheduler: null }, "absent by default");
  const bad = validateSettings({
    ...DEFAULT_SETTINGS,
    integrations: { runners: { url: "http://127.0.0.1:3800/api", tokenFile: "runners.token" } },
  });
  assertFalse(bad.ok);
  if (!bad.ok) {
    assertEquals(bad.errors.length, 2);
    assertStringIncludes(bad.errors[0], "integrations.runners.url");
    assertStringIncludes(bad.errors[1], "integrations.runners.tokenFile");
  }
});
