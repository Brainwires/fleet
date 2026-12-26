// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub's configuration: the documented example validates, an empty file runs the defaults with
// the two default rules, every kind of mistake is an error by path (unknown keys, a rule's missing
// channel, duplicate ids, a publicUrl with a path, half a TLS pair, half an SMTP login), and the live
// reload: a change is picked up by mtime and sha, a bad file keeps the last good copy and is logged,
// an unchanged mtime isn't even read. Fake files, injected clock.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  isOriginUrl,
  LiveConfig,
  parseConfigText,
  restartNeeded,
  validateConfig,
} from "../monitor/hub/config.ts";
import { T0 } from "./monitor-hub-helpers.ts";

/** The example in docs/monitor.md. */
const EXAMPLE = {
  listen: { host: "0.0.0.0", port: 8790, cert: null, key: null },
  publicUrl: "https://monitor.example.com",
  dataDir: "/var/lib/fleet-hub",
  adminTokenFile: "/etc/fleet-hub/admin-token",
  retention: { rawHours: 48, minuteDays: 30, hourDays: 365, maxDbMb: 2048 },
  offlineAfterS: 60,
  channels: {
    "ops-slack": { type: "slack", urlFile: "/etc/fleet-hub/slack-url" },
    hook: {
      type: "webhook",
      url: "https://hooks.example.com/x",
      secretFile: "/etc/fleet-hub/hook-secret",
    },
    mail: {
      type: "email",
      smtp: {
        host: "smtp.example.com",
        port: 587,
        starttls: true,
        user: "alerts",
        passwordFile: "/etc/fleet-hub/smtp-password",
      },
      from: "alerts@example.com",
      to: ["ops@example.com"],
    },
    phone: { type: "ntfy", url: "https://ntfy.sh/your-topic", tokenFile: null },
  },
  rules: [
    {
      id: "disk-90",
      kind: "threshold",
      metric: "disk.usedPct",
      op: ">",
      value: 90,
      forS: 300,
      hosts: ["*"],
      severity: "warning",
      channels: ["ops-slack"],
    },
    {
      id: "host-down",
      kind: "absence",
      forS: 120,
      hosts: ["*"],
      severity: "critical",
      channels: ["ops-slack", "mail"],
    },
  ],
};

const errorsOf = (doc: unknown): string[] => {
  const r = validateConfig(doc);
  return r.ok ? [] : r.errors;
};

Deno.test("config: the documented example validates and is completed", () => {
  const r = validateConfig(EXAMPLE);
  assert(r.ok, JSON.stringify(r));
  const c = r.config;
  assertEquals(c.publicUrl, "https://monitor.example.com");
  assertEquals(Object.keys(c.channels), ["ops-slack", "hook", "mail", "phone"]);
  assertEquals(c.rules.map((x) => x.id), ["disk-90", "host-down"]);
  assertEquals(c.rules[0].renotifyS, null);
  assertEquals(c.rules[1].kind, "absence");
  const mail = c.channels.mail;
  assert(mail.type === "email");
  assertEquals(mail.smtp.starttls, true);
  // A trailing slash on the public URL is dropped for the join lines.
  const slash = validateConfig({ ...EXAMPLE, publicUrl: "https://monitor.example.com/" });
  assert(slash.ok);
  assertEquals(slash.config.publicUrl, "https://monitor.example.com");
});

Deno.test("config: no file, or an empty object, is a working hub with the two default rules", () => {
  const r = validateConfig({});
  assert(r.ok);
  assertEquals(r.config, DEFAULT_CONFIG);
  assertEquals(r.config.listen.port, 8790);
  assertEquals(r.config.publicUrl, "http://localhost:8790");
  assertEquals(r.config.adminTokenFile, "fleet-hub-data/admin-token");
  assertEquals(r.config.rules, DEFAULT_RULES);
  assertEquals(r.config.channels, {});
  // A data dir of one's own moves the default token file; an explicit rules list replaces the defaults.
  const own = validateConfig({ dataDir: "/srv/hub/", rules: [], listen: { port: 9000 } });
  assert(own.ok);
  assertEquals([own.config.adminTokenFile, own.config.rules, own.config.publicUrl], [
    "/srv/hub/admin-token",
    [],
    "http://localhost:9000",
  ]);
});

Deno.test("config: every mistake is an error by path", () => {
  assertEquals(errorsOf([]), ["the file must hold a JSON object"]);
  assertEquals(errorsOf({ listne: {} }), [".listne: unknown key"]);
  assertEquals(errorsOf({ listen: { port: 70000 } }), [
    "listen.port: must be an integer from 1 to 65535",
  ]);
  assertEquals(errorsOf({ listen: { cert: "/c.pem" } }), ["listen: cert and key go together"]);
  assertEquals(errorsOf({ publicUrl: "https://monitor.example.com/hub" }), [
    "publicUrl: must be an http(s) origin with no path (agents sign the full request path)",
  ]);
  assertEquals(errorsOf({ publicUrl: "monitor.example.com" }).length, 1);
  assertEquals(errorsOf({ retention: { rawHours: 0 } }), [
    "retention.rawHours: must be a number from 1 to 8784",
  ]);
  assertEquals(errorsOf({ offlineAfterS: 5 }), [
    "offlineAfterS: must be a number from 10 to 86400",
  ]);
  assertEquals(errorsOf({ channels: [] }), ["channels: must be an object of name: channel"]);
  assertEquals(errorsOf({ channels: { "bad name": { type: "slack", urlFile: "/x" } } }), [
    "channels.bad name: a name is letters, digits, . _ -",
  ]);
  assertEquals(errorsOf({ channels: { x: { type: "pager" } } }), [
    "channels.x.type: must be one of slack, webhook, email, ntfy",
  ]);
  assertEquals(errorsOf({ channels: { x: { type: "slack", url: "https://hooks.example.com" } } }), [
    "channels.x.url: unknown key",
    "channels.x.urlFile: required",
  ]);
  assertEquals(
    errorsOf({ channels: { x: { type: "webhook", url: "https://hooks.example.com/x" } } }),
    [
      "channels.x.secretFile: required",
    ],
  );
  assertEquals(
    errorsOf({ channels: { x: { type: "webhook", url: "ftp://x", secretFile: "/s" } } }),
    [
      "channels.x.url: must be an http(s) URL",
    ],
  );
  assertEquals(
    errorsOf({
      channels: {
        m: {
          type: "email",
          smtp: { host: "smtp.example.com", user: "a" },
          from: "a@example.com",
          to: ["b@example.com"],
        },
      },
    }),
    ["channels.m.smtp: user and passwordFile go together"],
  );
  assertEquals(
    errorsOf({
      channels: { m: { type: "email", smtp: { host: "smtp.example.com" }, from: "nope", to: [] } },
    }),
    ["channels.m.from: must be an address", "channels.m.to: at least one address"],
  );
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "absence", forS: 60, channels: ["nope"] }] }), [
    'rules[0].channels[0]: no channel named "nope"',
  ]);
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "absence", metric: "cpu.pct" }] }), [
    "rules[0].metric: not for an absence rule",
  ]);
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "threshold", metric: "cpu.pct", op: ">" }] }), [
    "rules[0].value: required: a number",
  ]);
  assertEquals(
    errorsOf({ rules: [{ id: "a", kind: "threshold", metric: "cpu.usage", op: "=>", value: 1 }] }),
    [
      "rules[0].metric: must be one of cpu.pct, mem.usedPct, swap.usedPct, disk.usedPct, load1, temp.maxC, gpu.pct",
      "rules[0].op: must be one of >, >=, <, <=",
    ],
  );
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "absence" }, { id: "a", kind: "absence" }] }), [
    'rules: two rules named "a"',
  ]);
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "absence", hosts: ["web/1"] }] }), [
    "rules[0].hosts[0]: must be an agent id or glob",
    "rules[0].hosts: at least one glob",
  ]);
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "absence", renotifyS: 10 }] }), [
    "rules[0].renotifyS: must be a number from 60 to 604800",
  ]);
  assertEquals(errorsOf({ rules: [{ id: "a", kind: "absence", severity: "loud" }] }), [
    "rules[0].severity: must be one of info, warning, critical",
  ]);
  assertEquals(parseConfigText("{").ok, false);
  assertStringIncludes((parseConfigText("{") as { errors: string[] }).errors[0], "not JSON");
  assert(isOriginUrl("http://localhost:8790"));
  assert(isOriginUrl("https://monitor.example.com/"));
  assert(!isOriginUrl("https://monitor.example.com/?x=1"));
  assert(!isOriginUrl("https://user:pw@monitor.example.com"));
});

/** A fake file system for LiveConfig: one path, its text and mtime, counting reads. */
function fakeFs(text: string | null, mtime: number) {
  const fs = { text, mtime, reads: 0, logs: [] as string[] };
  const deps = {
    path: "/etc/fleet-hub/fleet-hub.json",
    readFile: () => {
      fs.reads++;
      return Promise.resolve(fs.text);
    },
    mtime: () => Promise.resolve(fs.text === null ? null : fs.mtime),
    log: (l: string) => fs.logs.push(l),
  };
  return { fs, deps };
}

Deno.test("live config: a changed file is reloaded; a bad one is logged and the last good kept", async () => {
  const { fs, deps } = fakeFs(JSON.stringify({ offlineAfterS: 90 }), T0);
  const live = await LiveConfig.open(deps, () => T0);
  assertEquals(live.current().offlineAfterS, 90);
  assertEquals(live.lastCheck.ok, true);
  // Same mtime: not even read.
  const reads = fs.reads;
  assertEquals(await live.check(T0 + 5000), false);
  assertEquals(fs.reads, reads);
  // A touch without a change: read, same sha, nothing swapped.
  fs.mtime = T0 + 1000;
  assertEquals(await live.check(T0 + 6000), false);
  assertEquals(fs.reads, reads + 1);
  // A real change.
  fs.text = JSON.stringify({ offlineAfterS: 120, rules: [] });
  fs.mtime = T0 + 2000;
  assertEquals(await live.check(T0 + 7000), true);
  assertEquals([live.current().offlineAfterS, live.current().rules], [120, []]);
  assertStringIncludes(fs.logs.at(-1)!, "config: reloaded");
  // A bad file: the last good one stays, the error is logged and reported.
  fs.text = JSON.stringify({ offlineAfterS: 1 });
  fs.mtime = T0 + 3000;
  assertEquals(await live.check(T0 + 8000), false);
  assertEquals(live.current().offlineAfterS, 120);
  assertEquals(live.lastCheck.ok, false);
  assertEquals(live.lastCheck.errors, ["offlineAfterS: must be a number from 10 to 86400"]);
  assertStringIncludes(fs.logs.at(-1)!, "keeping the last good one");
  // validateFile says what the file is like now without applying anything.
  fs.text = JSON.stringify({ offlineAfterS: 200 });
  const check = await live.validateFile(T0 + 9000);
  assertEquals([check.ok, check.at, check.path], [true, T0 + 9000, deps.path]);
  assertEquals(live.current().offlineAfterS, 120, "a check doesn't apply");
  // A change that needs a restart is named in the log, without overwriting live boot settings.
  fs.text = JSON.stringify({ listen: { port: 9999 }, offlineAfterS: 150 });
  fs.mtime = T0 + 4000;
  assertEquals(await live.check(T0 + 10_000), true);
  assertStringIncludes(fs.logs.at(-1)!, "a restart applies: listen");
  assertEquals(live.current().listen.port, 8790, "live boot port stays bound at startup value");
  assertEquals(live.current().offlineAfterS, 150, "reloadable field applies immediately");
  assertEquals(live.restartPending(), ["listen"]);
  // The file vanishes: nothing changes.
  fs.text = null;
  assertEquals(await live.check(T0 + 11_000), false);
  assertEquals(live.current().listen.port, 8790);
  assertEquals(live.current().offlineAfterS, 150);
});

Deno.test("live config: no file is the defaults and never reloads; a bad file at start is fatal", async () => {
  const none = await LiveConfig.open({
    path: null,
    readFile: () => Promise.resolve(null),
    mtime: () => Promise.resolve(null),
    log: () => {},
  }, () => T0);
  assertEquals(none.current(), DEFAULT_CONFIG);
  assertEquals(await none.check(T0), false);
  assertEquals((await none.validateFile(T0)).ok, true);
  await assertRejects(
    () => LiveConfig.open(fakeFs(null, T0).deps, () => T0),
    Error,
    "can't read the config file",
  );
  await assertRejects(
    () => LiveConfig.open(fakeFs("{ nope", T0).deps, () => T0),
    Error,
    "not JSON",
  );
  await assertRejects(
    () => LiveConfig.open(fakeFs('{"listen":{"port":0}}', T0).deps, () => T0),
    Error,
    "listen.port",
  );
  assertEquals(
    restartNeeded(DEFAULT_CONFIG, { ...DEFAULT_CONFIG, dataDir: "/x", adminTokenFile: "/y" }),
    ["dataDir", "adminTokenFile"],
  );
});

Deno.test("B-17: validateFile is side-effect-free on lastCheck, and boot fields never drift on reload", async () => {
  const { fs, deps } = fakeFs(
    JSON.stringify({ listen: { port: 8790 }, dataDir: "/srv/a", offlineAfterS: 60 }),
    T0,
  );
  const live = await LiveConfig.open(deps, () => T0);
  const initialLastCheck = live.lastCheck;

  // validateFile on broken disk text reports failure without mutating lastCheck or live config.
  fs.text = "{ broken json";
  const badCheck = await live.validateFile(T0 + 1000);
  assertEquals(badCheck.ok, false);
  assertEquals(live.lastCheck, initialLastCheck, "validateFile must not mutate lastCheck");

  // Reloading with changed boot fields keeps live boot fields intact and tracks restartPending.
  fs.text = JSON.stringify({
    listen: { port: 9999 },
    dataDir: "/srv/b",
    adminTokenFile: "/srv/b/token",
    offlineAfterS: 180,
  });
  fs.mtime = T0 + 2000;
  assertEquals(await live.check(T0 + 2000), true);
  assertEquals(live.current().listen.port, 8790);
  assertEquals(live.current().dataDir, "/srv/a");
  assertEquals(live.current().adminTokenFile, "/srv/a/admin-token");
  assertEquals(live.current().offlineAfterS, 180);
  assertEquals(live.restartPending(), ["listen", "dataDir", "adminTokenFile"]);

  // Reverting boot fields on disk clears restartPending.
  fs.text = JSON.stringify({
    listen: { port: 8790 },
    dataDir: "/srv/a",
    offlineAfterS: 90,
  });
  fs.mtime = T0 + 3000;
  assertEquals(await live.check(T0 + 3000), true);
  assertEquals(live.restartPending(), []);
  assertEquals(live.current().offlineAfterS, 90);
});
