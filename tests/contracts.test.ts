// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// The contracts between Fleet and the runner side (docs/contracts/): every schema in `schemas/` is
// draft 2020-12 within the subset tests/json-schema.ts validates; every conformance fixture in
// tests/fixtures/contracts/ is accepted (valid/) or refused (invalid/) by its schema; Fleet's own
// parsers accept every valid fixture; the requests Fleet builds conform; and the error-code table in
// docs/contracts/runners-api.md is the one lib/runners-api.ts maps. No network.
//
// Fixture layout (plain JSON, for the runner side's tests too):
//   tests/fixtures/contracts/<schema>/{valid,invalid}/*.json         the schema's root
//   tests/fixtures/contracts/<schema>/<def>/{valid,invalid}/*.json   one of its $defs
// where <schema> is a file `schemas/<schema>.schema.json`.

import "./fixture-settings.ts";
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { type Schema, unsupported, validate } from "./json-schema.ts";
import { currentPoolStarts, parsePoolState } from "../lib/pool-state.ts";
import { parsePoolHealth } from "../lib/health.ts";
import { parseCiLine } from "../lib/ci-ledger.ts";
import { spoolLine } from "../lib/hooks.ts";
import {
  applyArgs,
  checkArgs,
  configApiRequest,
  parseChange,
  parseHistory,
  parseSchema,
  parseShow,
  revertArgs,
} from "../lib/runner-config.ts";
import {
  parseRoutingHistory,
  parseRoutingPreview,
  parseRoutingSchema,
  parseRoutingShow,
} from "../lib/routing.ts";
import { routingApiRequest } from "../lib/routing-runner.ts";
import { apiHostTransport, hostApiRequest, poolApiRequest } from "../lib/controls.ts";
import {
  API_ERRORS,
  type ApiRequest,
  fetchRunnerLog,
  parseApiLauncherLog,
  type RunnersClient,
  toJsonRun,
} from "../lib/runners-api.ts";
import { parseLauncherName } from "../lib/runner-logs.ts";

const ROOT = new URL("../", import.meta.url);
const FIXTURES = new URL("tests/fixtures/contracts/", ROOT);

async function json(url: URL): Promise<unknown> {
  return JSON.parse(await Deno.readTextFile(url));
}

async function dirs(url: URL): Promise<string[]> {
  const out: string[] = [];
  for await (const e of Deno.readDir(url)) if (e.isDirectory) out.push(e.name);
  return out.sort();
}

async function files(url: URL): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const e of Deno.readDir(url)) {
      if (e.isFile && e.name.endsWith(".json")) out.push(e.name);
    }
  } catch {
    return [];
  }
  return out.sort();
}

/** A fixture set: the schema, the node it targets, and its valid / invalid files' contents. */
interface FixtureSet {
  readonly name: string;
  readonly root: Schema;
  readonly node: Schema;
  readonly valid: { file: string; value: unknown }[];
  readonly invalid: { file: string; value: unknown }[];
}

async function loadSet(name: string, root: Schema, node: Schema, dir: URL): Promise<FixtureSet> {
  const read = async (kind: string) =>
    await Promise.all(
      (await files(new URL(`${kind}/`, dir))).map(async (f) => ({
        file: `${name}/${kind}/${f}`,
        value: await json(new URL(`${kind}/${f}`, dir)),
      })),
    );
  return { name, root, node, valid: await read("valid"), invalid: await read("invalid") };
}

async function schemaNames(): Promise<string[]> {
  const out: string[] = [];
  for await (const e of Deno.readDir(new URL("schemas/", ROOT))) {
    if (e.isFile && e.name.endsWith(".schema.json")) {
      out.push(e.name.replace(/\.schema\.json$/, ""));
    }
  }
  return out.sort();
}

async function loadSchema(name: string): Promise<Record<string, unknown>> {
  return await json(new URL(`schemas/${name}.schema.json`, ROOT)) as Record<string, unknown>;
}

/** Every fixture set, by `<schema>` or `<schema>/<def>`. */
async function allSets(): Promise<Map<string, FixtureSet>> {
  const out = new Map<string, FixtureSet>();
  for (const name of await dirs(FIXTURES)) {
    const root = await loadSchema(name);
    const dir = new URL(`${name}/`, FIXTURES);
    const subs = await dirs(dir);
    if (subs.includes("valid") || subs.includes("invalid")) {
      out.set(name, await loadSet(name, root, root, dir));
      continue;
    }
    const defs = (root.$defs ?? {}) as Record<string, Schema>;
    for (const d of subs) {
      assert(defs[d] !== undefined, `${name}: no $def "${d}" for its fixtures`);
      out.set(
        `${name}/${d}`,
        await loadSet(`${name}/${d}`, root, { $ref: `#/$defs/${d}` }, new URL(`${d}/`, dir)),
      );
    }
  }
  return out;
}

const SETS = await allSets();
const set = (name: string): FixtureSet => {
  const s = SETS.get(name);
  assert(s, `no fixtures for ${name}`);
  return s;
};

Deno.test("contracts: every schema is draft 2020-12, licensed, and within the validated subset", async () => {
  const names = await schemaNames();
  assertEquals(names, [
    "ci-audit-line.v1",
    "ci-notice-line.v1",
    "pool-health.v1",
    "pool-state.v1",
    "runners-api.v1",
    "webhook-spool-line.v1",
  ]);
  for (const n of names) {
    const s = await loadSchema(n);
    assertEquals(s.$schema, "https://json-schema.org/draft/2020-12/schema", n);
    assert(String(s.$comment).startsWith("Copyright (c) Brainwires."), `${n}: no licence comment`);
    assertEquals(unsupported(s), [], `${n}: keywords the test validator doesn't know`);
  }
});

Deno.test("contracts: each fixture set has valid and invalid examples, and the schema agrees", () => {
  assert(SETS.size >= 25, `only ${SETS.size} fixture sets`);
  for (const s of SETS.values()) {
    assert(s.valid.length > 0, `${s.name}: no valid fixture`);
    assert(s.invalid.length > 0, `${s.name}: no invalid fixture`);
    for (const f of s.valid) {
      assertEquals(validate(f.value, s.node, s.root), [], `${f.file} should be valid`);
    }
    for (const f of s.invalid) {
      assertNotEquals(validate(f.value, s.node, s.root), [], `${f.file} should be refused`);
    }
  }
});

Deno.test("contracts: every runners API body has fixtures", async () => {
  const defs = Object.keys((await loadSchema("runners-api.v1")).$defs as object);
  // Building blocks, exercised through the bodies that use them.
  const parts = new Set([
    "generation",
    "configChangeId",
    "routingChangeId",
    "configKey",
    "message",
    "configSet",
    "routingRules",
    "launcherLog",
    "resumeRequest",
  ]);
  for (const d of defs) {
    if (!parts.has(d)) assert(SETS.has(`runners-api.v1/${d}`), `no fixtures for $def ${d}`);
  }
});

Deno.test("contracts: Fleet's parsers accept every valid pool-state, pool-health, ledger and spool fixture", () => {
  for (const f of set("pool-state.v1").valid) {
    const doc = parsePoolState(f.value);
    assert(doc, `${f.file}: parsePoolState refused it`);
    const raw = f.value as {
      checked_at: number;
      pools: Record<string, { draining?: unknown }>;
      hosts?: Record<string, { release: string | null; draining: unknown }>;
    };
    assertEquals(Object.keys(doc.pools).sort(), Object.keys(raw.pools).sort(), f.file);
    // The optional hosts and per-pool drains, read as published.
    assertEquals(Object.keys(doc.hosts).sort(), Object.keys(raw.hosts ?? {}).sort(), f.file);
    for (const [id, h] of Object.entries(raw.hosts ?? {})) {
      assertEquals(doc.hosts[id].release, h.release, f.file);
      assertEquals(doc.hosts[id].draining !== null, h.draining !== null, f.file);
    }
    for (const [id, p] of Object.entries(raw.pools)) {
      assertEquals(doc.pools[id].draining != null, p.draining != null, `${f.file}: ${id}`);
    }
    assertEquals(
      Object.keys(currentPoolStarts(doc, raw.checked_at * 1000)).length,
      Object.keys(raw.pools).length,
      f.file,
    );
  }
  for (const f of set("pool-health.v1").valid) {
    const raw = f.value as { checked_at: number; pools: object; hosts?: object };
    const h = parsePoolHealth(JSON.stringify(f.value), raw.checked_at * 1000);
    assert(h.state === "ok", `${f.file}: ${h.state}`);
    assertEquals(Object.keys(h.doc.pools).length, Object.keys(raw.pools).length, f.file);
    assertEquals(Object.keys(h.doc.hosts).length, Object.keys(raw.hosts ?? {}).length, f.file);
  }
  for (const [name, kind] of [["ci-audit-line.v1", "audit"], ["ci-notice-line.v1", "notice"]]) {
    for (const f of set(name).valid) {
      assertEquals(parseCiLine(JSON.stringify(f.value))?.kind, kind, f.file);
    }
    for (const f of set(name).invalid) {
      assertEquals(parseCiLine(JSON.stringify(f.value)), null, `${f.file}: the parser took it`);
    }
  }
  for (const f of set("webhook-spool-line.v1").valid) {
    const d = spoolLine(JSON.stringify(f.value));
    assert(d, `${f.file}: spoolLine refused it`);
    assert(d.receivedAt > 0, `${f.file}: no time`);
  }
  for (const f of set("webhook-spool-line.v1").invalid) {
    assertEquals(spoolLine(JSON.stringify(f.value)), null, `${f.file}: the parser took it`);
  }
});

Deno.test("contracts: Fleet's parsers accept every valid runners API response", async () => {
  const api = (d: string) => set(`runners-api.v1/${d}`).valid;
  for (const f of api("configSchemaResponse")) assert(parseSchema(f.value), f.file);
  for (const f of api("configShowResponse")) assert(parseShow(f.value), f.file);
  for (const f of api("configChange")) assert(parseChange(f.value), f.file);
  for (const f of api("configHistoryResponse")) {
    assertEquals(parseHistory(f.value).length, (f.value as unknown[]).length, f.file);
  }
  for (const f of api("routingSchemaResponse")) {
    const s = parseRoutingSchema(f.value);
    assert(s, f.file);
    assertEquals(s.pools.length, (f.value as { pools: unknown[] }).pools.length, f.file);
  }
  for (const f of api("routingShowResponse")) assert(parseRoutingShow(f.value), f.file);
  for (const f of api("routingPreviewResponse")) {
    const p = parseRoutingPreview(f.value);
    assert(p, f.file);
    assertEquals(p.classes.length, (f.value as { classes: unknown[] }).classes.length, f.file);
  }
  for (const f of api("routingChange")) assertEquals(parseRoutingHistory([f.value]).length, 1);
  for (const f of api("routingHistoryResponse")) {
    assertEquals(parseRoutingHistory(f.value).length, (f.value as unknown[]).length, f.file);
  }
  for (const f of api("logListResponse")) {
    for (const l of (f.value as { logs: { file: string }[] }).logs) {
      const pool = parseLauncherName(l.file)!.pool;
      assert(parseApiLauncherLog(l, pool), `${f.file}: ${l.file}`);
    }
  }
  for (const f of api("logViewResponse")) {
    const file = (f.value as { file: string }).file;
    const client: RunnersClient = {
      request: () => Promise.resolve({ status: 200, json: f.value, error: null }),
    };
    const v = await fetchRunnerLog(client, parseLauncherName(file)!.pool, file);
    assert(v, f.file);
    assertEquals(v.lines.length, (f.value as { lines: unknown[] }).lines.length, f.file);
  }
  for (const d of ["hostDrainResponse", "hostResumeResponse"]) {
    for (const f of api(d)) {
      const t = apiHostTransport({
        request: () => Promise.resolve({ status: 200, json: f.value, error: null }),
      });
      const r = await t.drainHost("linux-box", "", "fleet-jo");
      assertEquals(r.code, "ok", f.file);
      assertEquals(r.changed, (f.value as { changed: boolean }).changed, f.file);
    }
  }
  for (const f of api("error")) {
    const e = (f.value as { error: { code: string; message: string } }).error;
    const status = API_ERRORS.find((x) => x.code === e.code)!.status;
    const run = toJsonRun({ status, json: f.value, error: { code: e.code, message: e.message } });
    assertEquals(run.code, API_ERRORS.find((x) => x.code === e.code)!.exit, f.file);
  }
});

Deno.test("contracts: the requests Fleet builds conform to the request schemas", async () => {
  const root = await loadSchema("runners-api.v1");
  const check = (req: ApiRequest | null, def: string) => {
    assert(req, `no request for ${def}`);
    assertEquals(validate(req.body ?? {}, { $ref: `#/$defs/${def}` }, root), [], def);
  };
  const gen = "a".repeat(64);
  const changes = [{ key: "PAUSE_SECONDS", from: "180", to: "240" }];
  check(configApiRequest(checkArgs(changes)), "configCheckRequest");
  check(configApiRequest(applyArgs(gen, changes, "fleet-jo"), "token\n"), "configApplyRequest");
  check(
    configApiRequest(revertArgs("cfg-20261118-100000-abcd", gen, "fleet-jo"), "token\n"),
    "configRevertRequest",
  );
  const rules = JSON.stringify({ version: 1, classes: [] });
  check(routingApiRequest(["--preview"], rules), "routingPreviewRequest");
  check(routingApiRequest(["--preview", "--live"]), "routingPreviewRequest");
  check(
    routingApiRequest(["--apply", "--generation", gen, "--actor", "fleet-jo", "--dry-run"], rules),
    "routingApplyRequest",
  );
  check(
    routingApiRequest(
      ["--apply", "--generation", gen, "--actor", "fleet-jo", "--token-stdin"],
      `token\n${rules}`,
    ),
    "routingApplyRequest",
  );
  check(
    routingApiRequest([
      "--revert",
      "rt-20261118-100000-abcd",
      "--generation",
      gen,
      "--actor",
      "fleet-jo",
      "--token-stdin",
    ], "token\n"),
    "routingRevertRequest",
  );
  const pause = poolApiRequest({ kind: "pause", pool: "win-amd64", seconds: 60, reason: "x" });
  assert(pause.ok);
  check(pause.request, "pauseRequest");
  const resume = poolApiRequest({ kind: "resume", pool: "win-amd64" });
  assert(resume.ok);
  check(resume.request, "resumeRequest");
  check(
    hostApiRequest({ kind: "drain", host: "linux-box", reason: "kernel upgrade" }),
    "hostDrainRequest",
  );
  check(hostApiRequest({ kind: "drain", host: "linux-box" }), "hostDrainRequest");
  check(
    hostApiRequest({ kind: "drain", host: "linux-box", reason: "x".repeat(500) }),
    "hostDrainRequest",
  );
  check(hostApiRequest({ kind: "resume", host: "linux-box" }), "resumeRequest");
});

Deno.test("contracts: the error-code table in the doc is the one Fleet maps", async () => {
  const doc = await Deno.readTextFile(new URL("docs/contracts/runners-api.md", ROOT));
  for (const e of API_ERRORS) {
    const row = new RegExp(`\\|\\s*\`${e.code}\`\\s*\\|\\s*${e.status}\\s*\\|\\s*${e.exit}\\s*\\|`);
    assert(row.test(doc), `docs/contracts/runners-api.md has no row for ${e.code}`);
  }
});
