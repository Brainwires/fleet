// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Unit tests for Fleet M4 runner backends (`command` + `docker`), nonce-authenticated
// launcher protocol parser, and GitHub App JWT / installation token / JIT config minting.

import { assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import {
  buildDockerRunArgs,
  CommandBackend,
  createGitHubAppAuth,
  createRunnerBackend,
  DockerBackend,
  importGitHubAppKey,
  mintJitRunnerConfig,
  pkcs1ToPkcs8,
  type ProcessSpawner,
  ProtocolParser,
  REQUIRED_APP_PERMISSIONS,
  signGitHubAppJwt,
  type SpawnedProcess,
  validateCommandBackendConfig,
  validateDockerBackendConfig,
} from "../runners/mod.ts";

// ---------------------------------------------------------------------------
// Helpers for deterministic mock processes and RSA key fixtures
// ---------------------------------------------------------------------------

function makeFakeProcess(
  onStart: (hooks: {
    emitOut: (line: string) => void;
    emitErr: (line: string) => void;
    finish: (code: number) => void;
  }) => {
    onStdin?: (text: string) => void;
    onKill?: () => void;
  },
): SpawnedProcess {
  let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
  let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();

  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      outCtrl = c;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(c) {
      errCtrl = c;
    },
  });

  let resolveStatus!: (v: { code: number }) => void;
  const status = new Promise<{ code: number }>((res) => {
    resolveStatus = res;
  });

  let finished = false;
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    try {
      outCtrl.close();
    } catch { /* already closed */ }
    try {
      errCtrl.close();
    } catch { /* already closed */ }
    resolveStatus({ code });
  };

  const handlers = onStart({
    emitOut: (line) => {
      if (!finished) outCtrl.enqueue(enc.encode(`${line}\n`));
    },
    emitErr: (line) => {
      if (!finished) errCtrl.enqueue(enc.encode(`${line}\n`));
    },
    finish,
  });

  return {
    pid: 4242,
    stdout,
    stderr,
    writeStdin(text: string) {
      handlers.onStdin?.(text);
      return Promise.resolve();
    },
    closeStdin() {
      return Promise.resolve();
    },
    kill() {
      handlers.onKill?.();
      finish(143);
    },
    status,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function generateTestRsaKeyPem(): Promise<{
  readonly pkcs8Pem: string;
  readonly publicKey: CryptoKey;
}> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const b64 = bytesToBase64(pkcs8).match(/.{1,64}/g)!.join("\n");
  return {
    pkcs8Pem: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`,
    publicKey: pair.publicKey,
  };
}

// ---------------------------------------------------------------------------
// 1. ProtocolParser tests
// ---------------------------------------------------------------------------

Deno.test("ProtocolParser: authenticates nonce markers and ignores spoofed job output", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  const parser = new ProtocolParser(nonce, 1_000);

  assertEquals(parser.snapshot().phase, "booting");

  parser.feedLine(`FLEET_MARK ${nonce} FLEET_RUNNER_READY`);
  assertEquals(parser.snapshot().phase, "ready");

  parser.markConfigured();
  parser.feedLine("2027-01-01 00:00:01Z: Listening for Jobs");
  assertEquals(parser.snapshot().phase, "listening");

  parser.feedLine("Running job: build-and-test");
  assertEquals(parser.snapshot().phase, "running");
  assertEquals(parser.snapshot().jobName, "build-and-test");

  // Untrusted job stdout tries to spoof pool-pausing markers -> MUST be ignored once nonce seen.
  parser.feedLine("VERDICT: NOT CLEAN");
  parser.feedLine("DENEXT_RUNNER_OUTDATED");

  parser.feedLine(`FLEET_MARK ${nonce} FLEET_DISK_BEFORE_GB=80`);
  parser.feedLine(`FLEET_MARK ${nonce} FLEET_DISK_AFTER_GB=78`);
  parser.feedLine(`FLEET_MARK ${nonce} VERDICT: CLEAN`);
  parser.feedLine(`FLEET_LAUNCHER_EXIT ${nonce} rc=0`);

  const snap = parser.snapshot();
  assertEquals(snap.phase, "done");
  assertEquals(snap.result, {
    rc: 0,
    clean: true,
    runnerOutdated: false,
    idle: false,
    diskBeforeGb: 80,
    diskAfterGb: 78,
  });
});

Deno.test("ProtocolParser: NOT CLEAN is sticky and exit codes 6/7 set fail-closed flags", () => {
  const nonce = "abcdef0123456789abcdef0123456789";
  const p1 = new ProtocolParser(nonce, 1_000);
  p1.feedLine(`DENEXT_MARK ${nonce} VERDICT: NOT CLEAN`);
  p1.feedLine(`DENEXT_MARK ${nonce} VERDICT: CLEAN`);
  p1.markExited(0);
  assertEquals(p1.snapshot().result?.clean, false);

  const p2 = new ProtocolParser(nonce, 1_000);
  p2.markExited(7);
  assertEquals(p2.snapshot().result?.runnerOutdated, true);
  assertEquals(p2.snapshot().result?.clean, false);
});

// ---------------------------------------------------------------------------
// 2. GitHub App JWT, installation token caching, and JIT config minting
// ---------------------------------------------------------------------------

Deno.test("github-app: imports PEM/base64/hex keys, signs verifiable RS256 JWT, and wraps PKCS#1", async () => {
  const { pkcs8Pem, publicKey } = await generateTestRsaKeyPem();
  const keyFromPem = await importGitHubAppKey(pkcs8Pem);
  const keyFromB64 = await importGitHubAppKey(bytesToBase64(new TextEncoder().encode(pkcs8Pem)));
  const keyFromHex = await importGitHubAppKey(bytesToHex(new TextEncoder().encode(pkcs8Pem)));

  const nowMs = 1_800_000_000_000;
  for (const key of [keyFromPem, keyFromB64, keyFromHex]) {
    const jwt = await signGitHubAppJwt(key, 12345, nowMs);
    const [headB64, bodyB64, sigB64] = jwt.split(".");
    const payload = JSON.parse(atob(bodyB64.replaceAll("-", "+").replaceAll("_", "/")));
    assertEquals(payload.iss, "12345");
    assertEquals(payload.iat, Math.floor(nowMs / 1000) - 60);
    assertEquals(payload.exp, Math.floor(nowMs / 1000) + 540);

    const sigBin = atob(sigB64.replaceAll("-", "+").replaceAll("_", "/"));
    const sigBytes = Uint8Array.from(sigBin, (c) => c.charCodeAt(0));
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      sigBytes,
      new TextEncoder().encode(`${headB64}.${bodyB64}`),
    );
    assertEquals(verified, true);
  }

  // Sanity check PKCS#1 -> PKCS#8 DER wrapper structure (SEQUENCE { INTEGER 0, rsaEncryption, OCTET STRING })
  const wrapped = pkcs1ToPkcs8(new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]));
  assertEquals(wrapped[0], 0x30);
  assertEquals(REQUIRED_APP_PERMISSIONS.organization_self_hosted_runners, "write");
});

Deno.test("github-app: caches installation token, deduplicates refreshes, retries 401, and mints JIT config", async () => {
  const { pkcs8Pem } = await generateTestRsaKeyPem();
  let nowMs = 1_800_000_000_000;
  let tokenCalls = 0;
  let jitCalls = 0;

  const mockFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/app/installations/99/access_tokens")) {
      tokenCalls++;
      const authHeader = new Headers(init?.headers).get("authorization") ?? "";
      assertMatch(authHeader, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      return Promise.resolve(
        Response.json(
          {
            token: `ghs_token_${tokenCalls}`,
            expires_at: new Date(nowMs + 3_600_000).toISOString(),
          },
          { status: 201 },
        ),
      );
    }
    if (url.endsWith("/orgs/example-org/actions/runners/generate-jitconfig")) {
      jitCalls++;
      if (jitCalls === 1) {
        // Force a 401 to exercise invalidate + refresh retry
        return Promise.resolve(new Response("Bad credentials ghs_secretleak123", { status: 401 }));
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      assertEquals(body.name, "fleet-linux-1");
      assertEquals(body.runner_group_id, 3);
      return Promise.resolve(
        Response.json(
          {
            runner: { id: 777, name: "fleet-linux-1" },
            encoded_jit_config: "eyJyZWdpc3RlcmVkIjp0cnVlfQ==",
          },
          { status: 201 },
        ),
      );
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`));
  };

  const auth = createGitHubAppAuth({
    appId: 42,
    installationId: 99,
    privateKey: pkcs8Pem,
    fetch: mockFetch,
    now: () => nowMs,
  });

  // Concurrent calls share one in-flight mint
  const [t1, t2] = await Promise.all([auth.getToken(), auth.getToken()]);
  assertEquals(t1, "ghs_token_1");
  assertEquals(t2, "ghs_token_1");
  assertEquals(tokenCalls, 1);

  // Mint JIT config: first call hits 401 -> refreshes token -> succeeds on retry
  const jit = await mintJitRunnerConfig(auth, {
    org: "example-org",
    name: "fleet-linux-1",
    runnerGroupId: 3,
    labels: ["self-hosted", "fleet-linux"],
    fetch: mockFetch,
  });
  assertEquals(tokenCalls, 2);
  assertEquals(jitCalls, 2);
  assertEquals(jit.runnerId, 777);
  assertEquals(jit.encodedJitConfig, "eyJyZWdpc3RlcmVkIjp0cnVlfQ==");

  // Advance clock inside refresh window (within 10 min of expiry) -> refreshes proactively
  nowMs += 3_100_000;
  const t3 = await auth.getToken();
  assertEquals(t3, "ghs_token_3");
  assertEquals(tokenCalls, 3);
});

Deno.test("github-app: redacts leaked tokens from HTTP error responses", async () => {
  const { pkcs8Pem } = await generateTestRsaKeyPem();
  const auth = createGitHubAppAuth({
    appId: 42,
    installationId: 99,
    privateKey: pkcs8Pem,
    fetch: () => Promise.resolve(new Response("error ghs_SuperSecretToken999", { status: 500 })),
  });
  const err = await assertRejects(() => auth.getToken(), Error);
  assertEquals(err.message.includes("ghs_SuperSecretToken999"), false);
  assertEquals(err.message.includes("<redacted>"), true);
});

// ---------------------------------------------------------------------------
// 3. CommandBackend tests
// ---------------------------------------------------------------------------

Deno.test("CommandBackend: validates config, runs doctor, and executes full READY -> configure -> CLEAN lifecycle", async () => {
  assertThrows(
    () => validateCommandBackendConfig({ kind: "command", command: [] }),
    Error,
    "non-empty command array",
  );

  let receivedStdin = "";
  let spawnedArgs: readonly string[] = [];
  let spawnedEnv: Readonly<Record<string, string>> | undefined;

  const spawner: ProcessSpawner = {
    spawn(spec) {
      spawnedArgs = [spec.cmd, ...spec.args];
      spawnedEnv = spec.env;
      return makeFakeProcess(({ emitOut, finish }) => {
        const nonce = spec.env?.FLEET_MARKER_NONCE ?? "";
        queueMicrotask(() => emitOut(`FLEET_MARK ${nonce} FLEET_RUNNER_READY`));
        return {
          onStdin(text) {
            receivedStdin += text;
            emitOut("Listening for Jobs");
            emitOut("Running job: unit-tests");
            emitOut(`FLEET_MARK ${nonce} VERDICT: CLEAN`);
            finish(0);
          },
        };
      });
    },
    exec() {
      return Promise.resolve({ code: 0, stdout: "VERDICT: CLEAN\n", stderr: "" });
    },
    statExecutable(path) {
      return Promise.resolve({ exists: path === "/usr/local/bin/launch.sh", detail: `${path} ok` });
    },
  };

  const backend = createRunnerBackend(
    {
      kind: "command",
      command: ["/usr/local/bin/launch.sh", "--pool", "{pool}", "--slot", "{slot}"],
      scrubCommand: ["/usr/local/bin/launch.sh", "--scrub", "{pool}", "{slot}"],
    },
    { spawner, generateNonce: () => "11112222333344445555666677778888" },
  );

  const doc = await backend.doctor();
  assertEquals(doc.ok, true);
  assertEquals(doc.checks.length, 2);

  const sandbox = await backend.boot({ pool: "linux-x64", slot: 2 });
  assertEquals(spawnedArgs, ["/usr/local/bin/launch.sh", "--pool", "linux-x64", "--slot", "2"]);
  assertEquals(spawnedEnv?.FLEET_MARKER_NONCE, "11112222333344445555666677778888");
  assertEquals((await backend.list()).length, 1);

  await sandbox.configure("synthetic-jit-config-line");
  const result = await sandbox.wait();

  assertEquals(receivedStdin, "synthetic-jit-config-line\n");
  assertEquals(result.rc, 0);
  assertEquals(result.clean, true);
  assertEquals(sandbox.state().jobName, "unit-tests");
  assertEquals((await backend.list()).length, 0);

  const scrub = await backend.scrub("linux-x64", 2);
  assertEquals(scrub.clean, true);
});

Deno.test("CommandBackend: abort() sends ABORT over stdin and rejects subsequent configure()", async () => {
  let receivedStdin = "";
  const spawner: ProcessSpawner = {
    spawn() {
      return makeFakeProcess(({ finish }) => ({
        onStdin(text) {
          receivedStdin += text;
          finish(2);
        },
      }));
    },
    exec: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    statExecutable: () => Promise.resolve({ exists: true, detail: "ok" }),
  };

  const backend = new CommandBackend({ kind: "command", command: ["fake-launcher"] }, { spawner });
  const sb = await backend.boot({ pool: "mac-arm", slot: 1 });
  await sb.abort();
  await assertRejects(
    () => sb.configure("late-config"),
    Error,
    "already been configured or aborted",
  );
  const res = await sb.wait();
  assertEquals(receivedStdin, "ABORT\n");
  assertEquals(res.rc, 2);
});

// ---------------------------------------------------------------------------
// 4. DockerBackend tests
// ---------------------------------------------------------------------------

Deno.test("DockerBackend: enforces security invariants on config and buildDockerRunArgs", () => {
  // Refuses root and host UID 1001 collision
  assertThrows(
    () => validateDockerBackendConfig({ kind: "docker", image: "ci:latest", uid: 0 }),
    Error,
    ">= 1002",
  );
  assertThrows(
    () => validateDockerBackendConfig({ kind: "docker", image: "ci:latest", uid: 1001 }),
    Error,
    ">= 1002",
  );
  // Refuses unpinned dindImage
  assertThrows(
    () =>
      validateDockerBackendConfig({
        kind: "docker",
        image: "ci:latest",
        dindImage: "docker:29-dind-rootless",
      }),
    Error,
    "@sha256:",
  );
  // Refuses private/CGNAT DNS
  assertThrows(
    () =>
      validateDockerBackendConfig({
        kind: "docker",
        image: "ci:latest",
        dns: ["10.0.0.53"],
      }),
    Error,
    "non-public DNS",
  );

  const cfg = validateDockerBackendConfig({
    kind: "docker",
    image: "ghcr.io/example-org/fleet-ci-linux:24.04",
    policyHostPath: "/etc/fleet/allowlist.json",
    seccompProfile: "/etc/fleet/seccomp-job.json",
    apparmorProfile: "fleet-ci-job",
  });
  const args = buildDockerRunArgs(cfg, {
    containerName: "fleet-ci-linux-1-100",
    volumeName: "fleet-ci-linux-1-100-work",
    pool: "linux",
    slot: 1,
    nonce: "aabbccddeeff00112233445566778899",
    env: { CARGO_BUILD_JOBS: "4", ACTIONS_RUNNER_INPUT_JITCONFIG: "must-be-dropped" },
  });

  const joined = args.join(" ");
  assertEquals(joined.includes("--user 2001:2001"), true);
  assertEquals(joined.includes("--cap-drop ALL"), true);
  assertEquals(joined.includes("--security-opt no-new-privileges"), true);
  assertEquals(joined.includes("--security-opt seccomp=/etc/fleet/seccomp-job.json"), true);
  assertEquals(joined.includes("--security-opt apparmor=fleet-ci-job"), true);
  assertEquals(joined.includes("--privileged"), false);
  assertEquals(joined.includes("docker.sock"), false);
  assertEquals(joined.includes("must-be-dropped"), false);
  assertEquals(
    joined.includes(
      "type=bind,src=/etc/fleet/allowlist.json,dst=/usr/local/libexec/fleet-ci/allowlist.json,readonly",
    ),
    true,
  );
});

Deno.test("DockerBackend: doctor, boot, stdin JIT handoff, list, and post-job scrub lifecycle", async () => {
  const execCalls: string[] = [];
  let stdinSent = "";

  const spawner: ProcessSpawner = {
    exec(spec) {
      const cmdLine = `${spec.cmd} ${spec.args.join(" ")}`;
      execCalls.push(cmdLine);

      if (spec.args[0] === "info") {
        return Promise.resolve({ code: 0, stdout: "29.9.2\n", stderr: "" });
      }
      if (spec.args[0] === "image" && spec.args[1] === "inspect") {
        return Promise.resolve({ code: 0, stdout: "sha256:1234567890abcdef\n", stderr: "" });
      }
      if (spec.args[0] === "network" && spec.args[1] === "inspect") {
        return Promise.resolve({ code: 0, stdout: "icc=false\n", stderr: "" });
      }
      if (spec.args[0] === "ps" && spec.args.includes("--format")) {
        return Promise.resolve({
          code: 0,
          stdout: "fleet-ci-linux-1-100\tlinux\t1\trunning\n",
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    spawn() {
      return makeFakeProcess(({ emitOut, finish }) => ({
        onStdin(text) {
          stdinSent += text;
          emitOut("Listening for Jobs");
          emitOut("Running job: cargo-test");
          finish(0);
        },
      }));
    },
    statExecutable: () => Promise.resolve({ exists: true, detail: "ok" }),
  };

  const backend = new DockerBackend(
    { kind: "docker", image: "ghcr.io/example-org/fleet-ci-linux:24.04", network: "fleet-ci" },
    { spawner, now: () => 1_800_000_000_000 },
  );

  const doc = await backend.doctor();
  assertEquals(doc.ok, true);
  assertEquals(doc.checks.length, 3);

  const listed = await backend.list();
  assertEquals(listed.length, 1);
  assertEquals(listed[0].pool, "linux");

  const sb = await backend.boot({ pool: "linux", slot: 1 });
  assertEquals(sb.state().phase, "ready");
  await sb.configure("docker-jit-config-xyz");
  const res = await sb.wait();

  assertEquals(stdinSent, "docker-jit-config-xyz\n");
  assertEquals(res.rc, 0);
  assertEquals(res.clean, true);
  assertEquals(sb.state().jobName, "cargo-test");
  // Verify work volume was chowned to 2001:2001 (never 1001)
  assertEquals(execCalls.some((c) => c.includes("chown") && c.includes("2001:2001")), true);
});
