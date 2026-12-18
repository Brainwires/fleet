// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Where an alert's notification goes: a Slack incoming webhook (`{ text }`), a webhook of your own
// (the alert as JSON, `Fleet-Signature: sha256=<hex HMAC-SHA256 of the body with the secret>`),
// email (a small SMTP client: EHLO, STARTTLS through Deno.startTls, AUTH PLAIN or LOGIN, one plain
// text message) and ntfy (the text as the body, Title / Priority / Tags headers, a bearer token when
// configured). Each delivery gets SEND_TIMEOUT_MS and TRIES attempts with a backoff; the outcome is
// recorded on the alert. Secrets come from the channel's `*File` paths, read when a message is sent
// and never logged or returned. Every dependency on the machine (fetch, TCP, TLS, the clock, sleep,
// files) is injected, so the tests run against fakes and a loopback SMTP server.

import type { Channel } from "./config.ts";
import type { Delivery } from "./store.ts";
import type { Notification } from "./alerts.ts";

export const SEND_TIMEOUT_MS = 10_000;
export const TRIES = 3;
/** Pauses before the second and third try. */
export const BACKOFF_MS: readonly number[] = [1_000, 4_000];

export interface ChannelDeps {
  fetch: typeof fetch;
  /** A secret file's text (trimmed by the caller), or null when it can't be read. */
  readFile(path: string): Promise<string | null>;
  connect(opts: { hostname: string; port: number }): Promise<Deno.Conn>;
  startTls(conn: Deno.Conn, opts: { hostname: string }): Promise<Deno.Conn>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** A line for the hub's log (never a secret). */
  log(line: string): void;
  /** Per-try timeout; the default unless a test shortens it. */
  timeoutMs?: number;
}

/** The hub's name for itself in messages. */
const SENDER = "Fleet Monitor";

/** The words of a notification: a one-line title and a few lines of text. */
export function alertText(n: Notification): { title: string; text: string } {
  const a = n.alert;
  const state = n.kind === "resolved"
    ? "RESOLVED"
    : n.kind === "renotify"
    ? "STILL FIRING"
    : "FIRING";
  const title = `[${state}] ${a.severity}: ${a.message}`;
  const lines = [
    title,
    `rule: ${a.rule}`,
    `host: ${a.host}${a.key !== a.host ? ` (${a.key})` : ""}`,
    `since: ${new Date(a.startedAt).toISOString()}`,
  ];
  if (a.resolvedAt !== null) lines.push(`resolved: ${new Date(a.resolvedAt).toISOString()}`);
  if (a.ackedBy) lines.push(`acknowledged by ${a.ackedBy}`);
  return { title, text: lines.join("\n") };
}

/** What a webhook receives: the alert plus which event this is. */
export function webhookBody(n: Notification): string {
  const a = n.alert;
  return JSON.stringify({
    v: 1,
    event: n.kind,
    at: n.alert.resolvedAt ?? n.alert.startedAt,
    alert: {
      id: a.id,
      rule: a.rule,
      host: a.host,
      key: a.key,
      state: a.state,
      severity: a.severity,
      metric: a.metric,
      value: a.value,
      message: a.message,
      startedAt: a.startedAt,
      resolvedAt: a.resolvedAt,
      ackedBy: a.ackedBy,
      ackedAt: a.ackedAt,
      flapping: a.flapping,
    },
  });
}

const enc = new TextEncoder();

export async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** ntfy's priority (1 to 5) for a notification. */
export function ntfyPriority(n: Notification): number {
  if (n.kind === "resolved") return 2;
  return n.alert.severity === "critical" ? 5 : n.alert.severity === "warning" ? 4 : 3;
}

/** ntfy's tags (emoji short codes) for a notification. */
export function ntfyTags(n: Notification): string {
  if (n.kind === "resolved") return "white_check_mark,resolved";
  return `${n.alert.severity === "critical" ? "rotating_light" : "warning"},${n.alert.severity}`;
}

async function secret(d: ChannelDeps, path: string, what: string): Promise<string> {
  const text = await d.readFile(path);
  if (text === null) throw new Error(`can't read the ${what} file`);
  const value = text.trim();
  if (!value) throw new Error(`the ${what} file is empty`);
  return value;
}

/** Remove URLs (which may contain bearer/webhook secrets, e.g. Slack) from transport errors. */
function redactErrorUrl(msg: string, secretUrl: string): string {
  let out = secretUrl ? msg.replaceAll(secretUrl, "[redacted-url]") : msg;
  out = out.replace(/https?:\/\/[^\s)'"`]+/gi, (m) => {
    try {
      const u = new URL(m);
      return `${u.protocol}//${u.host}/[redacted]`;
    } catch {
      return "[redacted-url]";
    }
  });
  return out;
}

async function post(
  d: ChannelDeps,
  url: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await d.fetch(url, { method: "POST", body, headers, signal, redirect: "manual" });
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    throw new Error(redactErrorUrl(raw, url));
  }
  await res.body?.cancel();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** Send once; throws with a plain-words reason (never a secret) on failure. */
export async function sendOnce(
  ch: Channel,
  n: Notification,
  d: ChannelDeps,
  signal: AbortSignal,
): Promise<void> {
  const words = alertText(n);
  switch (ch.type) {
    case "slack": {
      const url = await secret(d, ch.urlFile, "Slack webhook URL");
      await post(d, url, JSON.stringify({ text: words.text }), {
        "content-type": "application/json",
      }, signal);
      return;
    }
    case "webhook": {
      const key = await secret(d, ch.secretFile, "webhook secret");
      const body = webhookBody(n);
      await post(d, ch.url, body, {
        "content-type": "application/json",
        "user-agent": "fleet-hub",
        "fleet-signature": `sha256=${await hmacSha256Hex(key, body)}`,
      }, signal);
      return;
    }
    case "ntfy": {
      const headers: Record<string, string> = {
        "content-type": "text/plain; charset=utf-8",
        title: words.title.replace(/[^\x20-\x7e]/g, "?").slice(0, 250),
        priority: String(ntfyPriority(n)),
        tags: ntfyTags(n),
      };
      if (ch.tokenFile) {
        headers.authorization = `Bearer ${await secret(d, ch.tokenFile, "ntfy token")}`;
      }
      await post(d, ch.url, words.text, headers, signal);
      return;
    }
    case "email": {
      const password = ch.smtp.passwordFile
        ? await secret(d, ch.smtp.passwordFile, "SMTP password")
        : null;
      await sendMail(d, ch, { subject: words.title, text: words.text }, password, signal);
      return;
    }
  }
}

/** Deliver with TRIES attempts; the outcome for the alert's record. */
export async function deliver(
  name: string,
  ch: Channel,
  n: Notification,
  d: ChannelDeps,
): Promise<Delivery> {
  let error = "";
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) await d.sleep(BACKOFF_MS[Math.min(i - 1, BACKOFF_MS.length - 1)]);
    const ctl = new AbortController();
    const timer = setTimeout(
      () => ctl.abort(new Error("timed out")),
      d.timeoutMs ?? SEND_TIMEOUT_MS,
    );
    try {
      await sendOnce(ch, n, d, ctl.signal);
      return { channel: name, ok: true, at: d.now() };
    } catch (e) {
      error = ctl.signal.aborted ? "timed out" : e instanceof Error ? e.message : String(e);
      d.log(`channel ${name} (${ch.type}): try ${i + 1} of ${TRIES} failed: ${error}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return { channel: name, ok: false, at: d.now(), error };
}

// ---- SMTP ----

/** One SMTP reply: the code and its lines (a multi-line reply's text, without the codes). */
interface Reply {
  code: number;
  lines: string[];
}

class LineReader {
  private buf = "";
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly dec = new TextDecoder();

  constructor(conn: Deno.Conn) {
    this.reader = conn.readable.getReader();
  }

  release(): void {
    this.reader.releaseLock();
  }

  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf("\r\n");
      if (i >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        return l;
      }
      if (this.buf.length > 64 * 1024) throw new Error("SMTP reply too long");
      const { value, done } = await this.reader.read();
      if (done) throw new Error("the SMTP server closed the connection");
      this.buf += this.dec.decode(value, { stream: true });
    }
  }

  async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      const l = await this.line();
      if (!/^\d{3}[ -]?/.test(l)) throw new Error("not an SMTP reply");
      lines.push(l.slice(4));
      if (l[3] !== "-") return { code: Number(l.slice(0, 3)), lines };
    }
  }
}

const b64 = (s: string): string => btoa(String.fromCharCode(...enc.encode(s)));

/** The message's lines with a leading dot doubled, as RFC 5321 wants. */
export function dotStuff(text: string): string {
  return text.split(/\r?\n/).map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n");
}

/** Send one message over SMTP. */
export async function sendMail(
  d: ChannelDeps,
  ch: Extract<Channel, { type: "email" }>,
  mail: { subject: string; text: string },
  password: string | null,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new Error("timed out");
  let conn = await new Promise<Deno.Conn>((resolve, reject) => {
    const abort = () => reject(new Error("timed out"));
    signal.addEventListener("abort", abort, { once: true });
    d.connect({ hostname: ch.smtp.host, port: ch.smtp.port }).then(
      (c) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          try {
            c.close();
          } catch {
            // already closed
          }
          reject(new Error("timed out"));
          return;
        }
        resolve(c);
      },
      (err) => {
        signal.removeEventListener("abort", abort);
        reject(err);
      },
    );
  });
  const close = () => {
    try {
      conn.close();
    } catch {
      // already closed
    }
  };
  const onAbort = () => close();
  signal.addEventListener("abort", onAbort, { once: true });
  let reader = new LineReader(conn);
  try {
    const say = async (cmd: string, expect: number[], what = cmd.split(" ")[0]): Promise<Reply> => {
      await conn.write(enc.encode(`${cmd}\r\n`));
      const r = await reader.reply();
      if (!expect.includes(r.code)) {
        throw new Error(`SMTP ${what}: ${r.code} ${r.lines[0] ?? ""}`.trim());
      }
      return r;
    };
    const greet = await reader.reply();
    if (greet.code !== 220) throw new Error(`SMTP greeting: ${greet.code}`);
    let ehlo = await say(`EHLO ${hostLabel(ch.from)}`, [250]);
    if (ch.smtp.starttls) {
      await say("STARTTLS", [220]);
      reader.release();
      conn = await d.startTls(conn, { hostname: ch.smtp.host });
      reader = new LineReader(conn);
      ehlo = await say(`EHLO ${hostLabel(ch.from)}`, [250]);
    }
    if (ch.smtp.user !== null && password !== null) {
      const auth = ehlo.lines.find((l) => /^AUTH\b/i.test(l))?.toUpperCase() ?? "AUTH PLAIN";
      if (auth.includes("PLAIN") || !auth.includes("LOGIN")) {
        await say(`AUTH PLAIN ${b64(`\0${ch.smtp.user}\0${password}`)}`, [235], "AUTH");
      } else {
        await say("AUTH LOGIN", [334], "AUTH");
        await say(b64(ch.smtp.user), [334], "AUTH");
        await say(b64(password), [235], "AUTH");
      }
    }
    await say(`MAIL FROM:<${ch.from}>`, [250]);
    for (const to of ch.to) await say(`RCPT TO:<${to}>`, [250, 251]);
    await say("DATA", [354]);
    const headers = [
      `From: ${SENDER} <${ch.from}>`,
      `To: ${ch.to.join(", ")}`,
      `Subject: ${mail.subject.replace(/[\r\n]+/g, " ").slice(0, 200)}`,
      `Date: ${new Date(d.now()).toUTCString()}`,
      `Message-ID: <${d.now().toString(36)}.${Math.random().toString(36).slice(2)}@${
        hostLabel(ch.from)
      }>`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
      "",
    ];
    await conn.write(enc.encode(`${headers.join("\r\n")}\r\n${dotStuff(mail.text)}\r\n.\r\n`));
    const sent = await reader.reply();
    if (sent.code !== 250) throw new Error(`SMTP DATA: ${sent.code} ${sent.lines[0] ?? ""}`.trim());
    await conn.write(enc.encode("QUIT\r\n"));
    try {
      await reader.reply();
    } catch {
      // Some servers close right after the 221; the message is already accepted.
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.release();
    } catch {
      // the stream may be closed already
    }
    close();
  }
}

/** The domain of an address, for EHLO and the Message-ID. */
const hostLabel = (addr: string): string => addr.split("@")[1] || "fleet-hub";
