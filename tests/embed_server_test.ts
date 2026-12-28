// Unit tests for Fleet's loopback tile embed server (`lib/embed-server.ts`).

import { assert, assertEquals } from "@std/assert";
import { createEmbedServer, EMBED_RPC_METHODS } from "../lib/embed-server.ts";

const TOKEN = "test-embed-token-0123456789abcdefghijklmnopqrstuvwxyz";
const enc = new TextEncoder();

function makeServer() {
  const files = new Map<string, Uint8Array>([
    ["/out/index.html", enc.encode("<!doctype html><title>Fleet</title>")],
    ["/out/styles.css", enc.encode("body { color: #fff; }")],
    ["/out/_denext/client/app.js", enc.encode("console.log('ok');")],
  ]);
  const calls: Array<{ method: string; args: unknown }> = [];
  const server = createEmbedServer({
    token: TOKEN,
    version: "0.2.4",
    outDir: "/out",
    readFile: (p) => {
      const data = files.get(p);
      if (!data) return Promise.reject(new Deno.errors.NotFound(p));
      return Promise.resolve(data);
    },
    rpc: {
      snapshot: (args) => {
        calls.push({ method: "snapshot", args });
        return { summary: { running: 2, queued: 1, severity: "ok" } };
      },
      setToken: () => {
        calls.push({ method: "setToken", args: null });
        return { ok: true };
      },
    },
  });
  return { server, calls };
}

function req(
  path: string,
  init: RequestInit & { host?: string; origin?: string; token?: string | null } = {},
): Request {
  const headers = new Headers(init.headers);
  headers.set("host", init.host ?? "127.0.0.1:8790");
  if (init.origin) headers.set("origin", init.origin);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  return new Request(`http://127.0.0.1:8790${path}`, { ...init, headers });
}

Deno.test("embed-server: /ui/health enforces loopback Host, Origin, and Bearer token", async () => {
  const { server } = makeServer();
  // Missing token -> 401
  assertEquals((await server.handler(req("/ui/health"))).status, 401);
  // Wrong token -> 401
  assertEquals((await server.handler(req("/ui/health", { token: "wrong" }))).status, 401);
  // Non-loopback host -> 403
  assertEquals(
    (await server.handler(req("/ui/health", { host: "evil.example", token: TOKEN }))).status,
    403,
  );
  // Non-loopback origin -> 403
  assertEquals(
    (await server.handler(req("/ui/health", { origin: "https://evil.example", token: TOKEN })))
      .status,
    403,
  );
  // Valid token + loopback host + desktop app origin -> 200
  const ok = await server.handler(
    req("/ui/health", { origin: "qutty://app", token: TOKEN }),
  );
  assertEquals(ok.status, 200);
  const body = await ok.json();
  assertEquals(body.ok, true);
  assertEquals(body.mode, "tile");
  assertEquals(body.version, "0.2.4");
  assert(body.methods.includes("snapshot"));
  assert(!body.methods.includes("setToken"));
  server.stop();
});

Deno.test("embed-server: /ui/rpc dispatches allowlisted methods and blocks settings/token methods", async () => {
  const { server, calls } = makeServer();
  // Disallowed method (even if present in rpc map) -> 403
  assert(!EMBED_RPC_METHODS.has("setToken"));
  assert(!EMBED_RPC_METHODS.has("saveSettings"));
  assert(!EMBED_RPC_METHODS.has("clearToken"));
  const blocked = await server.handler(
    req("/ui/rpc/setToken", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ token: "ghp_xxx" }),
    }),
  );
  assertEquals(blocked.status, 403);
  assertEquals(calls.length, 0);

  // Allowlisted method -> 200 with structured result
  const res = await server.handler(
    req("/ui/rpc/snapshot", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ visible: true }),
    }),
  );
  assertEquals(res.status, 200);
  const data = await res.json();
  assertEquals(data.ok, true);
  assertEquals(data.result.summary.running, 2);
  assertEquals(calls, [{ method: "snapshot", args: { visible: true } }]);
  server.stop();
});

Deno.test("embed-server: static UI serves out/ with frame-ancestors CSP and blocks traversal", async () => {
  const { server } = makeServer();
  const root = await server.handler(req("/?mode=tile"));
  assertEquals(root.status, 200);
  assertEquals(root.headers.get("content-type"), "text/html; charset=utf-8");
  const csp = root.headers.get("content-security-policy") ?? "";
  assert(csp.includes("frame-ancestors"), csp);
  assert(csp.includes("http://127.0.0.1:*"), csp);
  assert(csp.includes("qutty:"), csp);
  assertEquals(await root.text(), "<!doctype html><title>Fleet</title>");

  const css = await server.handler(req("/styles.css"));
  assertEquals(css.status, 200);
  assertEquals(css.headers.get("content-type"), "text/css; charset=utf-8");

  // Directory traversal blocked
  const trav = await server.handler(req("/..%2F..%2Fetc%2Fpasswd"));
  assertEquals(trav.status, 403);
  server.stop();
});

Deno.test("embed-server: /ui/events pushes SSE notifications and closes cleanly", async () => {
  const { server } = makeServer();
  const ac = new AbortController();
  const res = await server.handler(
    req("/ui/events", { token: TOKEN, signal: ac.signal }),
  );
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const first = await reader.read();
  assert(dec.decode(first.value).includes("event: ready"));

  server.notify("changed");
  const second = await reader.read();
  assert(dec.decode(second.value).includes("event: changed"));

  server.stop();
  ac.abort();
  await reader.cancel().catch(() => {});
});
