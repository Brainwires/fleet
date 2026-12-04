// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The e2e's fake Slack and webhook receiver: records every POST to /slack and /webhook, checks the
// webhook's `Fleet-Signature: sha256=<hex HMAC-SHA256 of the body>` against E2E_SECRET, and answers
// what it recorded at GET /records. Memory only; it lives as long as the e2e's compose project.
//
//   deno run --allow-net --allow-env=E2E_SECRET,E2E_PORT monitor/e2e/receiver.ts

interface Received {
  path: string;
  at: number;
  body: unknown;
  /** The webhook's signature verified (null for Slack, which isn't signed). */
  signatureValid: boolean | null;
}

const secret = (Deno.env.get("E2E_SECRET") ?? "").trim();
if (!secret) {
  console.error("receiver: E2E_SECRET is empty");
  Deno.exit(2);
}
const port = Number(Deno.env.get("E2E_PORT") ?? "8080");
const enc = new TextEncoder();
const key = await crypto.subtle.importKey(
  "raw",
  enc.encode(secret),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign"],
);
const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

const records: Received[] = [];

async function signatureValid(header: string | null, body: string): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const want = hex(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  const got = header.slice("sha256=".length).toLowerCase();
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

Deno.serve(
  { hostname: "0.0.0.0", port, onListen: () => console.error(`receiver on :${port}`) },
  async (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/records") return Response.json({ records });
    if (req.method !== "POST" || (path !== "/slack" && path !== "/webhook")) {
      return new Response("not found\n", { status: 404 });
    }
    const text = await req.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Kept as text.
    }
    const valid = path === "/webhook"
      ? await signatureValid(req.headers.get("fleet-signature"), text)
      : null;
    records.push({ path, at: Date.now(), body, signatureValid: valid });
    console.error(
      `receiver: POST ${path}${valid === null ? "" : valid ? " (signed)" : " (BAD signature)"}`,
    );
    return valid === false
      ? new Response("bad signature\n", { status: 401 })
      : new Response("ok\n");
  },
);
