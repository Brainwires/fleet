// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet M4 hardened `docker` runner backend adapter.
//
// Runs one throwaway non-root container per GitHub Actions job behind the frozen M4
// `RunnerBackend` contract:
//   - Dedicated non-root UID/GID (default 2001:2001; fail-closed refusing UID < 1002 to avoid
//     root or host UID 1001 collisions)
//   - `--cap-drop ALL` + `--security-opt no-new-privileges` (or audited 8-cap sudo set when
//     `allowSudo: true`; never `--privileged`, never host `/var/run/docker.sock`)
//   - Isolated user-defined Docker bridge network with ICC disabled (`enable_icc=false`)
//   - Public-only DNS resolvers (`--dns-search .`; private/link-local/tailnet resolvers refused)
//   - Labelled per-job work volume (`fleet-ci=1`, `fleet-ci.pool=<pool>`, `fleet-ci.slot=<slot>`)
//     created before READY and scrubbed on teardown, emitting `VERDICT: CLEAN | NOT CLEAN`
//   - JIT runner config delivered ONLY over stdin, never in argv, env, or logs.

import {
  type BootSpec,
  type DoctorCheck,
  type DoctorReport,
  generateLaunchNonce,
  ProtocolParser,
  type RunnerBackend,
  type RunnerSandbox,
  type RunningSandboxSummary,
  type SandboxResult,
  type SandboxState,
  type ScrubReport,
  validatePoolName,
  validateSlotNumber,
} from "../protocol.ts";
import { type CommandOutput, defaultProcessSpawner, type ProcessSpawner } from "./command.ts";

/** Minimal capability set required only when `allowSudo: true`. */
export const DOCKER_SUDO_CAPABILITIES: readonly string[] = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "SETUID",
  "SETGID",
  "AUDIT_WRITE",
  "KILL",
];

/** Configuration for the hardened `docker` runner backend. */
export interface DockerBackendConfig {
  readonly kind: "docker";
  /** Container image tag or digest (e.g. `ghcr.io/brainwires/fleet-ci-linux:24.04`). */
  readonly image: string;
  /** Isolated bridge network name (default `fleet-ci`). */
  readonly network?: string;
  /** Non-root container UID (default `2001`; must be >= 1002). */
  readonly uid?: number;
  /** Non-root container GID (default `2001`; must be >= 1002). */
  readonly gid?: number;
  /** Container memory limit (default `4g`). */
  readonly memory?: string;
  /** Container memory+swap limit (default `8g`). */
  readonly memorySwap?: string;
  /** CPU quota (default `4`). */
  readonly cpus?: number;
  /** PID limit (default `4096`). */
  readonly pidsLimit?: number;
  /** Public IPv4 DNS resolvers (default `["1.1.1.1", "8.8.8.8"]`). */
  readonly dns?: readonly string[];
  /** Optional custom seccomp JSON profile path on the host. */
  readonly seccompProfile?: string;
  /** Optional AppArmor profile name (e.g. `fleet-ci-job`). */
  readonly apparmorProfile?: string;
  /** Allow in-container `sudo` using only {@linkcode DOCKER_SUDO_CAPABILITIES} (default `false`). */
  readonly allowSudo?: boolean;
  /** Optional rootless DinD sidecar image; MUST be pinned by `@sha256:`. */
  readonly dindImage?: string;
  /** Optional container entrypoint command (default `["/usr/local/libexec/fleet-ci/runner-wrap.sh", "/home/runner/actions-runner"]`). */
  readonly entrypointCmd?: readonly string[];
  /** Optional read-only host path to the allowlist policy JSON mounted inside the container. */
  readonly policyHostPath?: string;
  /** Container path for the work volume (default `/home/runner/work`). */
  readonly workDir?: string;
  /** Hard wall-clock runtime cap in ms (default 6 h). */
  readonly maxRuntimeMs?: number;
}

const DOCKER_SIZE_RE = /^[1-9][0-9]*[mg]$/;
const PUBLIC_IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  return false;
}

export interface ResolvedDockerBackendConfig {
  readonly kind: "docker";
  readonly image: string;
  readonly network: string;
  readonly uid: number;
  readonly gid: number;
  readonly memory: string;
  readonly memorySwap: string;
  readonly cpus: number;
  readonly pidsLimit: number;
  readonly dns: readonly string[];
  readonly seccompProfile: string | null;
  readonly apparmorProfile: string | null;
  readonly allowSudo: boolean;
  readonly dindImage: string | null;
  readonly entrypointCmd: readonly string[];
  readonly policyHostPath: string | null;
  readonly workDir: string;
  readonly maxRuntimeMs: number;
}

/** Validate and normalize a {@linkcode DockerBackendConfig} fail-closed. */
export function validateDockerBackendConfig(
  cfg: DockerBackendConfig,
): ResolvedDockerBackendConfig {
  if (cfg.kind !== "docker") {
    throw new Error(`Expected backend kind "docker", got "${String(cfg.kind)}"`);
  }
  const image = cfg.image?.trim();
  if (!image || /\s/.test(image)) {
    throw new Error("Docker backend requires a non-empty image without whitespace");
  }
  const network = (cfg.network ?? "fleet-ci").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(network)) {
    throw new Error(`Invalid Docker network name: "${network}"`);
  }
  const uid = cfg.uid ?? 2001;
  const gid = cfg.gid ?? 2001;
  if (!Number.isInteger(uid) || uid < 1002 || !Number.isInteger(gid) || gid < 1002) {
    throw new Error(
      `Refusing Docker uid:gid ${uid}:${gid} (must be integers >= 1002 to avoid root and host UID 1001 collisions)`,
    );
  }
  const memory = (cfg.memory ?? "4g").trim();
  const memorySwap = (cfg.memorySwap ?? "8g").trim();
  if (!DOCKER_SIZE_RE.test(memory)) {
    throw new Error(`Invalid Docker memory limit "${memory}" (expected <N>m or <N>g)`);
  }
  if (!DOCKER_SIZE_RE.test(memorySwap)) {
    throw new Error(`Invalid Docker memorySwap limit "${memorySwap}" (expected <N>m or <N>g)`);
  }
  const cpus = cfg.cpus ?? 4;
  if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 256) {
    throw new Error(`Invalid Docker cpus value: ${cpus}`);
  }
  const pidsLimit = cfg.pidsLimit ?? 4096;
  if (!Number.isInteger(pidsLimit) || pidsLimit < 64 || pidsLimit > 65536) {
    throw new Error(`Invalid Docker pidsLimit value: ${pidsLimit}`);
  }
  const dns = cfg.dns ?? ["1.1.1.1", "8.8.8.8"];
  if (dns.length === 0 || dns.length > 3) {
    throw new Error("Docker dns must contain 1..3 public IPv4 resolvers");
  }
  for (const ns of dns) {
    if (!PUBLIC_IPV4_RE.test(ns) || isPrivateOrReservedIpv4(ns)) {
      throw new Error(`Refusing non-public DNS resolver "${ns}" for CI containers`);
    }
  }
  const dindImage = cfg.dindImage?.trim() || null;
  if (dindImage && !/@sha256:[a-f0-9]{64}$/i.test(dindImage)) {
    throw new Error("dindImage must be pinned by @sha256:<64-hex-digest>");
  }
  const maxRuntimeMs = cfg.maxRuntimeMs ?? 6 * 60 * 60 * 1000;
  if (!Number.isFinite(maxRuntimeMs) || maxRuntimeMs < 1_000 || maxRuntimeMs > 86_400_000) {
    throw new Error("maxRuntimeMs must be between 1000 and 86400000");
  }

  return {
    kind: "docker",
    image,
    network,
    uid,
    gid,
    memory,
    memorySwap,
    cpus,
    pidsLimit,
    dns: [...dns],
    seccompProfile: cfg.seccompProfile?.trim() || null,
    apparmorProfile: cfg.apparmorProfile?.trim() || null,
    allowSudo: cfg.allowSudo ?? false,
    dindImage,
    entrypointCmd: cfg.entrypointCmd?.length
      ? [...cfg.entrypointCmd]
      : ["/usr/local/libexec/fleet-ci/runner-wrap.sh", "/home/runner/actions-runner"],
    policyHostPath: cfg.policyHostPath?.trim() || null,
    workDir: cfg.workDir?.trim() || "/home/runner/work",
    maxRuntimeMs,
  };
}

export interface DockerRunBuildParams {
  readonly containerName: string;
  readonly volumeName: string;
  readonly pool: string;
  readonly slot: number;
  readonly nonce: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** Build the hardened `docker run` argument vector enforcing every container security invariant. */
export function buildDockerRunArgs(
  cfg: ResolvedDockerBackendConfig,
  params: DockerRunBuildParams,
): string[] {
  const pool = validatePoolName(params.pool);
  const slot = validateSlotNumber(params.slot);

  const args: string[] = [
    "run",
    "-i",
    "--rm",
    "--init",
    "--name",
    params.containerName,
    "--hostname",
    "fleet-ci",
    "--label",
    "fleet-ci=1",
    "--label",
    `fleet-ci.pool=${pool}`,
    "--label",
    `fleet-ci.slot=${slot}`,
    "--user",
    `${cfg.uid}:${cfg.gid}`,
    "--workdir",
    "/home/runner",
    "--network",
    cfg.network,
    "--dns-search",
    ".",
  ];

  for (const ns of cfg.dns) {
    args.push("--dns", ns);
  }

  args.push(
    "--pids-limit",
    String(cfg.pidsLimit),
    "--memory",
    cfg.memory,
    "--memory-swap",
    cfg.memorySwap,
    "--cpus",
    String(cfg.cpus),
    "--cpu-shares",
    "512",
    "--mount",
    `type=volume,src=${params.volumeName},dst=${cfg.workDir}`,
  );

  if (cfg.policyHostPath) {
    args.push(
      "--mount",
      `type=bind,src=${cfg.policyHostPath},dst=/usr/local/libexec/fleet-ci/allowlist.json,readonly`,
    );
  }

  if (cfg.allowSudo) {
    args.push("--cap-drop", "ALL");
    for (const cap of DOCKER_SUDO_CAPABILITIES) {
      args.push("--cap-add", cap);
    }
  } else {
    args.push("--cap-drop", "ALL", "--security-opt", "no-new-privileges");
  }

  if (cfg.seccompProfile) {
    args.push("--security-opt", `seccomp=${cfg.seccompProfile}`);
  }
  if (cfg.apparmorProfile) {
    args.push("--security-opt", `apparmor=${cfg.apparmorProfile}`);
  }

  args.push("-e", `FLEET_POOL=${pool}`, "-e", `FLEET_SLOT=${slot}`);
  if (params.env) {
    for (const [k, v] of Object.entries(params.env)) {
      if (/^[A-Z_][A-Z0-9_]*$/i.test(k) && !k.includes("JITCONFIG")) {
        args.push("-e", `${k}=${v}`);
      }
    }
  }

  args.push(cfg.image, ...cfg.entrypointCmd);
  return args;
}

export interface DockerBackendOptions {
  readonly spawner?: ProcessSpawner;
  readonly now?: () => number;
  readonly generateNonce?: () => string;
}

async function pumpDockerLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = carry + decoder.decode(value, { stream: true });
      const parts = chunk.split("\n");
      carry = parts.pop() ?? "";
      for (const line of parts) onLine(line);
    }
    carry += decoder.decode();
    if (carry.length > 0) onLine(carry);
  } finally {
    reader.releaseLock();
  }
}

/** Hardened `docker` runner backend implementing the frozen M4 {@linkcode RunnerBackend} contract. */
export class DockerBackend implements RunnerBackend {
  readonly kind = "docker" as const;
  readonly #cfg: ResolvedDockerBackendConfig;
  readonly #spawner: ProcessSpawner;
  readonly #now: () => number;
  readonly #genNonce: () => string;

  constructor(cfg: DockerBackendConfig, opts: DockerBackendOptions = {}) {
    this.#cfg = validateDockerBackendConfig(cfg);
    this.#spawner = opts.spawner ?? defaultProcessSpawner;
    this.#now = opts.now ?? (() => Date.now());
    this.#genNonce = opts.generateNonce ?? generateLaunchNonce;
  }

  get config(): ResolvedDockerBackendConfig {
    return this.#cfg;
  }

  #docker(args: readonly string[]): Promise<CommandOutput> {
    return this.#spawner.exec({ cmd: "docker", args });
  }

  async doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];

    const info = await this.#docker(["info", "--format", "{{.ServerVersion}}"]);
    checks.push({
      name: "docker-daemon",
      ok: info.code === 0 && info.stdout.trim().length > 0,
      detail: info.code === 0
        ? `Docker ${info.stdout.trim()} reachable`
        : `docker info failed: ${info.stderr.trim() || `rc=${info.code}`}`,
    });

    const img = await this.#docker(["image", "inspect", this.#cfg.image, "--format", "{{.Id}}"]);
    checks.push({
      name: "runner-image",
      ok: img.code === 0 && img.stdout.trim().length > 0,
      detail: img.code === 0
        ? `image ${this.#cfg.image} present (${img.stdout.trim().slice(0, 19)})`
        : `image ${this.#cfg.image} missing`,
    });

    const net = await this.#docker([
      "network",
      "inspect",
      this.#cfg.network,
      "--format",
      'icc={{index .Options "com.docker.network.bridge.enable_icc"}}',
    ]);
    const iccOff = net.code === 0 && net.stdout.trim() === "icc=false";
    checks.push({
      name: "isolated-network",
      ok: iccOff,
      detail: iccOff
        ? `network ${this.#cfg.network} present with enable_icc=false`
        : `network ${this.#cfg.network} missing or ICC enabled (got "${
          net.stdout.trim() || net.stderr.trim()
        }")`,
    });

    if (this.#cfg.seccompProfile) {
      const stat = await this.#spawner.statExecutable(this.#cfg.seccompProfile);
      checks.push({
        name: "seccomp-profile",
        ok: stat.exists,
        detail: stat.detail,
      });
    }

    return {
      backend: this.kind,
      ok: checks.every((c) => c.ok),
      checks,
    };
  }

  async scrub(pool: string, slot: number): Promise<ScrubReport> {
    const safePool = validatePoolName(pool);
    const safeSlot = validateSlotNumber(slot);
    const removed: string[] = [];

    const ps = await this.#docker([
      "ps",
      "-aq",
      "-f",
      "label=fleet-ci=1",
      "-f",
      `label=fleet-ci.pool=${safePool}`,
      "-f",
      `label=fleet-ci.slot=${safeSlot}`,
    ]);
    const cids = ps.stdout.split(/\s+/).filter(Boolean);
    for (const cid of cids) {
      await this.#docker(["rm", "-f", "-v", cid]);
      removed.push(`container:${cid}`);
    }

    const vols = await this.#docker([
      "volume",
      "ls",
      "-q",
      "-f",
      "label=fleet-ci=1",
      "-f",
      `label=fleet-ci.pool=${safePool}`,
      "-f",
      `label=fleet-ci.slot=${safeSlot}`,
    ]);
    const vids = vols.stdout.split(/\s+/).filter(Boolean);
    for (const vid of vids) {
      await this.#docker(["volume", "rm", "-f", vid]);
      removed.push(`volume:${vid}`);
    }

    const verifyC = await this.#docker([
      "ps",
      "-aq",
      "-f",
      "label=fleet-ci=1",
      "-f",
      `label=fleet-ci.pool=${safePool}`,
      "-f",
      `label=fleet-ci.slot=${safeSlot}`,
    ]);
    const verifyV = await this.#docker([
      "volume",
      "ls",
      "-q",
      "-f",
      "label=fleet-ci=1",
      "-f",
      `label=fleet-ci.pool=${safePool}`,
      "-f",
      `label=fleet-ci.slot=${safeSlot}`,
    ]);
    const clean = verifyC.stdout.trim() === "" && verifyV.stdout.trim() === "";
    return {
      pool: safePool,
      slot: safeSlot,
      clean,
      removed,
      detail: clean
        ? `VERDICT: CLEAN (removed ${removed.length} leftover object(s))`
        : `VERDICT: NOT CLEAN (leftover containers/volumes remain for ${safePool}/${safeSlot})`,
    };
  }

  async list(): Promise<readonly RunningSandboxSummary[]> {
    const out = await this.#docker([
      "ps",
      "-f",
      "label=fleet-ci=1",
      "--format",
      '{{.Names}}\t{{.Label "fleet-ci.pool"}}\t{{.Label "fleet-ci.slot"}}\t{{.State}}',
    ]);
    if (out.code !== 0) return [];
    const items: RunningSandboxSummary[] = [];
    for (const line of out.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [id, pool, slotRaw, status] = trimmed.split("\t");
      const slot = Number.parseInt(slotRaw ?? "", 10);
      if (id && pool && Number.isInteger(slot)) {
        items.push({ id, pool, slot, backend: this.kind, status: status || "running" });
      }
    }
    return items;
  }

  async boot(spec: BootSpec): Promise<RunnerSandbox> {
    const pool = validatePoolName(spec.pool);
    const slot = validateSlotNumber(spec.slot);
    const nonce = this.#genNonce();
    const ts = Math.floor(this.#now() / 1000);
    const containerName = `fleet-ci-${pool}-${slot}-${ts}`;
    const volumeName = `${containerName}-work`;

    // 1. Pre-scrub any leftover slot resources (fail closed if not clean)
    const preScrub = await this.scrub(pool, slot);
    if (!preScrub.clean) {
      throw new Error(`Refusing to boot ${containerName}: ${preScrub.detail}`);
    }

    // 2. Create per-job work volume and hand ownership to the dedicated non-root UID:GID
    const volCreate = await this.#docker([
      "volume",
      "create",
      "--label",
      "fleet-ci=1",
      "--label",
      `fleet-ci.pool=${pool}`,
      "--label",
      `fleet-ci.slot=${slot}`,
      volumeName,
    ]);
    if (volCreate.code !== 0) {
      throw new Error(`docker volume create ${volumeName} failed: ${volCreate.stderr.trim()}`);
    }

    const chown = await this.#docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "CHOWN",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "0:0",
      "--entrypoint",
      "chown",
      "--mount",
      `type=volume,src=${volumeName},dst=/w`,
      this.#cfg.image,
      `${this.#cfg.uid}:${this.#cfg.gid}`,
      "/w",
    ]);
    if (chown.code !== 0) {
      await this.#docker(["volume", "rm", "-f", volumeName]);
      throw new Error(
        `Failed to chown work volume ${volumeName} to ${this.#cfg.uid}:${this.#cfg.gid}`,
      );
    }

    const runArgs = buildDockerRunArgs(this.#cfg, {
      containerName,
      volumeName,
      pool,
      slot,
      nonce,
      env: spec.env,
    });

    const parser = new ProtocolParser(nonce, this.#now());
    // Volume prepared and container ready to accept JIT config on stdin.
    parser.feedLine(`FLEET_MARK ${nonce} FLEET_RUNNER_READY`);

    const proc = this.#spawner.spawn({ cmd: "docker", args: runArgs });
    const maxRuntimeMs = spec.maxRuntimeMs ?? this.#cfg.maxRuntimeMs;

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.#docker(["kill", containerName]).catch(() => {});
      proc.kill("SIGTERM");
    }, maxRuntimeMs);

    const outDone = pumpDockerLines(proc.stdout, (line) => parser.feedLine(line));
    const errDone = pumpDockerLines(proc.stderr, (line) => parser.feedLine(line));

    const finished: Promise<SandboxResult> = Promise.all([proc.status, outDone, errDone]).then(
      async ([status]) => {
        clearTimeout(timer);
        const post = await this.scrub(pool, slot);
        parser.feedLine(
          `FLEET_MARK ${nonce} ${post.clean ? "VERDICT: CLEAN" : "VERDICT: NOT CLEAN"}`,
        );
        parser.markExited(
          status.code,
          timedOut ? `container exceeded maxRuntimeMs (${maxRuntimeMs}ms)` : undefined,
        );
        return parser.snapshot().result!;
      },
    );

    let stdinConsumed = false;

    return {
      id: containerName,
      pool,
      slot,
      nonce,
      state: (): SandboxState => parser.snapshot(),
      async configure(jitConfig: string): Promise<void> {
        const trimmed = jitConfig.trim();
        if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) {
          throw new Error("JIT runner config must be a single non-empty line");
        }
        if (stdinConsumed) {
          throw new Error(`Sandbox ${containerName} has already been configured or aborted`);
        }
        stdinConsumed = true;
        parser.markConfigured();
        await proc.writeStdin(`${trimmed}\n`);
      },
      async abort(): Promise<void> {
        if (stdinConsumed) {
          throw new Error(`Cannot abort sandbox ${containerName} after configure()`);
        }
        stdinConsumed = true;
        await proc.writeStdin("ABORT\n").catch(() => {});
        await proc.closeStdin();
      },
      wait: () => finished,
      dispose: async (): Promise<void> => {
        clearTimeout(timer);
        await proc.closeStdin().catch(() => {});
        await this.#docker(["rm", "-f", "-v", containerName]).catch(() => {});
        await this.#docker(["volume", "rm", "-f", volumeName]).catch(() => {});
      },
    };
  }
}
