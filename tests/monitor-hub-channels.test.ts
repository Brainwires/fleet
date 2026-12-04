// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// fleet-hub's notification channels: the Slack JSON, the webhook body and its HMAC header, the ntfy
// headers, three tries with a backoff and a per-try timeout, secrets read from files and never in
// an error, and an SMTP conversation against a fake server on the loopback interface (the only
// network in these tests; it is closed at the end). Injected fetch, clock and sleep.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Notification } from "../monitor/hub/alerts.ts";
import {
  alertText,
  BACKOFF_MS,
  type ChannelDeps,
  deliver,
  dotStuff,
  hmacSha256Hex,
  ntfyPriority,
  ntfyTags,
  webhookBody,
} from "../monitor/hub/channels.ts";
import type { Channel } from "../monitor/hub/config.ts";
import { T0 } from "./monitor-hub-helpers.ts";

const RULE = {
  id: "disk-90",
  kind: "threshold",
  metric: "disk.usedPct",
  op: ">",
  value: 90,
  forS: 300,
  hosts: ["*"],
  severity: "warning",
  channels: ["ops"],
  renotifyS: null,
} as const;

const firing: Notification = {
  kind: "firing",
  rule: RULE,
  alert: {
    id: 7,
    rule: "disk-90",
    host: "web-1",
    key: "web-1/root",
    state: "firing",
    severity: "warning",
    metric: "disk.usedPct",
    value: 93.2,
    message: "web-1: disk root used % 93.2 > 90 for 300 s",
    startedAt: T0,
    resolvedAt: null,
    ackedBy: null,
    ackedAt: null,
    flapping: false,
    notifiedAt: null,
    deliveries: [],
  },
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function fakeDeps(
  files: Record<string, string>,
  answer: (call: Call, n: number) => Response | Promise<Response>,
): ChannelDeps & { calls: Call[]; slept: number[]; logs: string[] } {
  const calls: Call[] = [];
  const slept: number[] = [];
  const logs: string[] = [];
  return {
    calls,
    slept,
    logs,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
      const call = {
        url: String(input),
        method: init?.method ?? "GET",
        headers,
        body: String(init?.body ?? ""),
      };
      calls.push(call);
      return await answer(call, calls.length);
    }) as typeof fetch,
    readFile: (path) => Promise.resolve(files[path] ?? null),
    connect: () => Promise.reject(new Error("no TCP in this test")),
    startTls: () => Promise.reject(new Error("no TLS in this test")),
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    now: () => T0 + 1,
    log: (l) => logs.push(l),
    timeoutMs: 50,
  };
}

Deno.test("slack: the webhook URL from its file, a {text} body", async () => {
  const d = fakeDeps({
    "/etc/fleet-hub/slack-url": "https://hooks.example.com/services/T000/B000/XXXX\n",
  }, () => new Response("ok"));
  const ch: Channel = { type: "slack", urlFile: "/etc/fleet-hub/slack-url" };
  const r = await deliver("ops", ch, firing, d);
  assertEquals(r, { channel: "ops", ok: true, at: T0 + 1 });
  assertEquals(d.calls.length, 1);
  assertEquals(d.calls[0].url, "https://hooks.example.com/services/T000/B000/XXXX");
  assertEquals(d.calls[0].method, "POST");
  assertEquals(d.calls[0].headers["content-type"], "application/json");
  const body = JSON.parse(d.calls[0].body);
  assertEquals(Object.keys(body), ["text"]);
  assertStringIncludes(body.text, "[FIRING] warning: web-1: disk root used % 93.2 > 90 for 300 s");
  assertStringIncludes(body.text, "host: web-1 (web-1/root)");
  assertEquals(d.slept, []);
});

Deno.test("webhook: the alert as JSON with a sha256= HMAC of the exact body", async () => {
  const d = fakeDeps({ "/s": "topsecret\n" }, () => new Response(null, { status: 204 }));
  const ch: Channel = { type: "webhook", url: "https://hooks.example.com/x", secretFile: "/s" };
  const r = await deliver("hook", ch, {
    ...firing,
    kind: "resolved",
    alert: { ...firing.alert, state: "resolved", resolvedAt: T0 + 60_000 },
  }, d);
  assertEquals(r.ok, true);
  const call = d.calls[0];
  assertEquals(call.url, "https://hooks.example.com/x");
  assertEquals(call.headers["content-type"], "application/json");
  assertEquals(
    call.headers["fleet-signature"],
    `sha256=${await hmacSha256Hex("topsecret", call.body)}`,
  );
  // The same HMAC computed independently.
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("topsecret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(call.body)),
  );
  assertEquals(
    call.headers["fleet-signature"].slice(7),
    Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join(""),
  );
  const body = JSON.parse(call.body);
  assertEquals([body.v, body.event, body.at, body.alert.id, body.alert.state, body.alert.key], [
    1,
    "resolved",
    T0 + 60_000,
    7,
    "resolved",
    "web-1/root",
  ]);
  assertEquals("deliveries" in body.alert, false);
  assertEquals(JSON.parse(webhookBody(firing)).event, "firing");
});

Deno.test("ntfy: Title / Priority / Tags headers, a bearer token when configured", async () => {
  const d = fakeDeps({ "/t": "tk_abc" }, () => new Response("{}"));
  const r = await deliver(
    "phone",
    { type: "ntfy", url: "https://ntfy.sh/your-topic", tokenFile: "/t" },
    firing,
    d,
  );
  assertEquals(r.ok, true);
  const h = d.calls[0].headers;
  assertEquals(h.title, alertText(firing).title);
  assertEquals(h.priority, "4");
  assertEquals(h.tags, "warning,warning");
  assertEquals(h.authorization, "Bearer tk_abc");
  assertEquals(d.calls[0].body, alertText(firing).text);
  const critical = { ...firing, alert: { ...firing.alert, severity: "critical" as const } };
  assertEquals([ntfyPriority(critical), ntfyTags(critical)], [5, "rotating_light,critical"]);
  assertEquals([
    ntfyPriority({ ...firing, kind: "resolved" }),
    ntfyTags({ ...firing, kind: "resolved" }),
  ], [2, "white_check_mark,resolved"]);
  const d2 = fakeDeps({}, () => new Response("{}"));
  await deliver(
    "phone",
    { type: "ntfy", url: "https://ntfy.sh/your-topic", tokenFile: null },
    firing,
    d2,
  );
  assertEquals("authorization" in d2.calls[0].headers, false);
});

Deno.test("retries: three tries with the backoff, a failure after the third, a timeout per try", async () => {
  const flaky = fakeDeps(
    { "/t": "x" },
    (_c, n) => (n < 3 ? new Response("nope", { status: 500 }) : new Response("ok")),
  );
  const ch: Channel = { type: "ntfy", url: "https://ntfy.example.com/t", tokenFile: null };
  const r = await deliver("phone", ch, firing, flaky);
  assertEquals([r.ok, flaky.calls.length, flaky.slept], [true, 3, [...BACKOFF_MS]]);
  assertEquals(flaky.logs.length, 2);
  assertStringIncludes(flaky.logs[0], "try 1 of 3 failed: HTTP 500");

  const dead = fakeDeps({}, () => new Response("nope", { status: 503 }));
  const r2 = await deliver("phone", ch, firing, dead);
  assertEquals(r2, { channel: "phone", ok: false, at: T0 + 1, error: "HTTP 503" });
  assertEquals(dead.calls.length, 3);

  // A server that never answers: each try ends when its signal aborts (timeoutMs is 50 here).
  const hanging = fakeDeps({}, () => new Response("unused"));
  hanging.fetch = ((_: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as typeof fetch;
  const r3 = await deliver("phone", ch, firing, hanging);
  assertEquals([r3.ok, r3.error], [false, "timed out"]);
});

Deno.test("secrets: an unreadable or empty secret file fails without a request and without the secret in the error", async () => {
  const d = fakeDeps({ "/empty": "  \n" }, () => new Response("ok"));
  const missing = await deliver("ops", { type: "slack", urlFile: "/nope" }, firing, d);
  assertEquals([missing.ok, missing.error], [false, "can't read the Slack webhook URL file"]);
  const empty = await deliver(
    "hook",
    { type: "webhook", url: "https://hooks.example.com/x", secretFile: "/empty" },
    firing,
    d,
  );
  assertEquals([empty.ok, empty.error], [false, "the webhook secret file is empty"]);
  assertEquals(d.calls, []);
  // A secret never appears in a log line.
  const leaky = fakeDeps({ "/s": "hunter2" }, () => new Response("x", { status: 500 }));
  await deliver(
    "hook",
    { type: "webhook", url: "https://hooks.example.com/x", secretFile: "/s" },
    firing,
    leaky,
  );
  assert(leaky.logs.every((l) => !l.includes("hunter2")));
});

Deno.test("dot stuffing", () => {
  assertEquals(dotStuff("a\n.b\n..c\nd."), "a\r\n..b\r\n...c\r\nd.");
});

/** A fake SMTP server: records the client's lines, answers like a mail server would. */
function fakeSmtp(): {
  port: number;
  lines: string[];
  data: string[];
  done: Promise<void>;
  close(): void;
} {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const lines: string[] = [];
  const data: string[] = [];
  const enc = new TextEncoder();
  const done = (async () => {
    const conn = await listener.accept();
    const reader = conn.readable.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const readLine = async (): Promise<string | null> => {
      for (;;) {
        const i = buf.indexOf("\r\n");
        if (i >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 2);
          return l;
        }
        const { value, done } = await reader.read();
        if (done) return null;
        buf += dec.decode(value, { stream: true });
      }
    };
    const say = (s: string) => conn.write(enc.encode(`${s}\r\n`));
    await say("220 smtp.example.com ESMTP");
    let inData = false;
    for (;;) {
      const l = await readLine();
      if (l === null) break;
      if (inData) {
        if (l === ".") {
          inData = false;
          await say("250 2.0.0 queued");
        } else data.push(l);
        continue;
      }
      lines.push(l);
      const cmd = l.split(" ")[0].toUpperCase();
      if (cmd === "EHLO") {
        await conn.write(enc.encode("250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n"));
      } else if (cmd === "AUTH") await say("235 2.7.0 ok");
      else if (cmd === "MAIL" || cmd === "RCPT") await say("250 ok");
      else if (cmd === "DATA") {
        inData = true;
        await say("354 go ahead");
      } else if (cmd === "QUIT") {
        await say("221 bye");
        break;
      } else await say("500 what");
    }
    reader.releaseLock();
    try {
      conn.close();
    } catch {
      // closed by the client already
    }
  })();
  return {
    port: (listener.addr as Deno.NetAddr).port,
    lines,
    data,
    done,
    close: () => listener.close(),
  };
}

Deno.test("email: the SMTP conversation (EHLO, AUTH PLAIN, MAIL, RCPT, DATA, QUIT) against a loopback server", async () => {
  const server = fakeSmtp();
  try {
    const d: ChannelDeps = {
      fetch: () => Promise.reject(new Error("no http in this test")),
      readFile: (p) => Promise.resolve(p === "/pw" ? "s3cret\n" : null),
      connect: (o) => Deno.connect(o),
      startTls: () => Promise.reject(new Error("STARTTLS not expected here")),
      sleep: () => Promise.resolve(),
      now: () => T0,
      log: () => {},
      timeoutMs: 5_000,
    };
    const ch: Channel = {
      type: "email",
      smtp: {
        host: "127.0.0.1",
        port: server.port,
        starttls: false,
        user: "alerts",
        passwordFile: "/pw",
      },
      from: "alerts@example.com",
      to: ["ops@example.com", "oncall@example.com"],
    };
    const r = await deliver("mail", ch, firing, d);
    await server.done;
    assertEquals(r, { channel: "mail", ok: true, at: T0 });
    assertEquals(server.lines, [
      "EHLO example.com",
      `AUTH PLAIN ${btoa("\0alerts\0s3cret")}`,
      "MAIL FROM:<alerts@example.com>",
      "RCPT TO:<ops@example.com>",
      "RCPT TO:<oncall@example.com>",
      "DATA",
      "QUIT",
    ]);
    const msg = server.data.join("\n");
    assertStringIncludes(msg, "From: Fleet Monitor <alerts@example.com>");
    assertStringIncludes(msg, "To: ops@example.com, oncall@example.com");
    assertStringIncludes(msg, `Subject: ${alertText(firing).title}`);
    assertStringIncludes(msg, "Content-Type: text/plain; charset=utf-8");
    assertStringIncludes(msg, "\nrule: disk-90");
    assert(!msg.includes("s3cret"));
  } finally {
    server.close();
  }
});

Deno.test("email: a refusal is an error with the server's code, never the password", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const served = (async () => {
    const conn = await listener.accept();
    await conn.write(new TextEncoder().encode("554 no service for you\r\n"));
    // Wait for the client to go away.
    const buf = new Uint8Array(1024);
    try {
      await conn.read(buf);
    } catch {
      // closed
    }
    try {
      conn.close();
    } catch {
      // closed already
    }
  })();
  try {
    const d: ChannelDeps = {
      fetch: () => Promise.reject(new Error("no http")),
      readFile: () => Promise.resolve("pw"),
      connect: (o) => Deno.connect(o),
      startTls: () => Promise.reject(new Error("no tls")),
      sleep: () => Promise.resolve(),
      now: () => T0,
      log: () => {},
      timeoutMs: 5_000,
    };
    const ch: Channel = {
      type: "email",
      smtp: {
        host: "127.0.0.1",
        port: (listener.addr as Deno.NetAddr).port,
        starttls: false,
        user: null,
        passwordFile: null,
      },
      from: "alerts@example.com",
      to: ["ops@example.com"],
    };
    // One try only is enough here: the fake accepts a single connection.
    const ctl = new AbortController();
    const { sendOnce } = await import("../monitor/hub/channels.ts");
    let error = "";
    try {
      await sendOnce(ch, firing, d, ctl.signal);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    assertEquals(error, "SMTP greeting: 554");
    await served;
  } finally {
    listener.close();
  }
});
