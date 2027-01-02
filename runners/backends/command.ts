// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet M4 `command` runner backend adapter.
//
// Executes any local program or script that speaks the Fleet / Denext single-use launcher
// protocol (`FLEET_RUNNER_READY` / `DENEXT_RUNNER_READY`, JIT config or `ABORT` on stdin,
// `VERDICT: CLEAN | NOT CLEAN`). Supports `{pool}` and `{slot}` argument substitution,
// nonce-authenticated markers (`FLEET_MARKER_NONCE` / `DENEXT_MARKER_NONCE`), hard wall-clock
// timeouts, and injectable process execution for unit tests.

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

/** Configuration for the `command` runner backend. */
export interface CommandBackendConfig {
  readonly kind: "command";
  /** Executable and arguments (`{pool}` and `{slot}` placeholders are expanded per launch). */
  readonly command: readonly string[];
  /** Optional scrub command (`{pool}` and `{slot}` placeholders expanded). */
  readonly scrubCommand?: readonly string[];
  /** Optional non-secret static environment variables passed to the launcher. */
  readonly env?: Readonly<Record<string, string>>;
  /** Optional working directory. */
  readonly cwd?: string;
  /** Default hard wall-clock cap per sandbox in ms (default 6 h). */
  readonly maxRuntimeMs?: number;
}

/** One-shot command output used by `doctor()` and `scrub()`. */
export interface CommandOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Streaming child process handle used by `boot()`. */
export interface SpawnedProcess {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  writeStdin(text: string): Promise<void>;
  closeStdin(): Promise<void>;
  kill(signal?: Deno.Signal): void;
  readonly status: Promise<{ readonly code: number }>;
}

/** Injectable process runtime so `CommandBackend` is 100% unit-testable without real subprocesses. */
export interface ProcessSpawner {
  spawn(spec: {
    readonly cmd: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
  }): SpawnedProcess;
  exec(spec: {
    readonly cmd: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
  }): Promise<CommandOutput>;
  statExecutable(path: string): Promise<{ readonly exists: boolean; readonly detail: string }>;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** Default Deno-backed {@linkcode ProcessSpawner}. */
export const defaultProcessSpawner: ProcessSpawner = {
  spawn(spec) {
    const child = new Deno.Command(spec.cmd, {
      args: [...spec.args],
      env: spec.env ? { ...spec.env } : undefined,
      cwd: spec.cwd,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    let closed = false;
    return {
      pid: child.pid,
      stdout: child.stdout,
      stderr: child.stderr,
      async writeStdin(text: string) {
        if (closed) throw new Error("Sandbox stdin is already closed");
        await writer.write(TEXT_ENCODER.encode(text));
      },
      async closeStdin() {
        if (closed) return;
        closed = true;
        await writer.close().catch(() => {});
      },
      kill(signal: Deno.Signal = "SIGTERM") {
        try {
          child.kill(signal);
        } catch {
          // Process may already have exited.
        }
      },
      status: child.status.then((s) => ({ code: s.code })),
    };
  },
  async exec(spec) {
    const out = await new Deno.Command(spec.cmd, {
      args: [...spec.args],
      env: spec.env ? { ...spec.env } : undefined,
      cwd: spec.cwd,
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code: out.code,
      stdout: TEXT_DECODER.decode(out.stdout),
      stderr: TEXT_DECODER.decode(out.stderr),
    };
  },
  async statExecutable(path: string) {
    try {
      const info = await Deno.stat(path);
      if (!info.isFile) return { exists: false, detail: `${path} is not a regular file` };
      return { exists: true, detail: `${path} exists (${info.size} bytes)` };
    } catch (err) {
      return { exists: false, detail: `${path}: ${(err as Error).message}` };
    }
  },
};

/** Validate a {@linkcode CommandBackendConfig} fail-closed. */
export function validateCommandBackendConfig(cfg: CommandBackendConfig): CommandBackendConfig {
  if (cfg.kind !== "command") {
    throw new Error(`Expected backend kind "command", got "${String(cfg.kind)}"`);
  }
  if (!Array.isArray(cfg.command) || cfg.command.length === 0 || !cfg.command[0]?.trim()) {
    throw new Error("Command backend requires a non-empty command array");
  }
  if (
    cfg.scrubCommand !== undefined &&
    (!Array.isArray(cfg.scrubCommand) || cfg.scrubCommand.length === 0 ||
      !cfg.scrubCommand[0]?.trim())
  ) {
    throw new Error("scrubCommand must be a non-empty command array when provided");
  }
  if (
    cfg.maxRuntimeMs !== undefined &&
    (!Number.isFinite(cfg.maxRuntimeMs) || cfg.maxRuntimeMs < 1_000 ||
      cfg.maxRuntimeMs > 86_400_000)
  ) {
    throw new Error("maxRuntimeMs must be between 1000 and 86400000");
  }
  return cfg;
}

/** Substitute `{pool}` and `{slot}` placeholders without invoking a shell. */
export function expandCommandTemplate(
  argv: readonly string[],
  pool: string,
  slot: number,
): string[] {
  const safePool = validatePoolName(pool);
  const safeSlot = String(validateSlotNumber(slot));
  return argv.map((arg) => arg.replaceAll("{pool}", safePool).replaceAll("{slot}", safeSlot));
}

async function pumpLines(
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

export interface CommandBackendOptions {
  readonly spawner?: ProcessSpawner;
  readonly now?: () => number;
  readonly generateNonce?: () => string;
}

/** Generic `command` runner backend implementing the frozen M4 {@linkcode RunnerBackend} contract. */
export class CommandBackend implements RunnerBackend {
  readonly kind = "command" as const;
  readonly #cfg: CommandBackendConfig;
  readonly #spawner: ProcessSpawner;
  readonly #now: () => number;
  readonly #genNonce: () => string;
  readonly #active = new Map<string, RunningSandboxSummary>();

  constructor(cfg: CommandBackendConfig, opts: CommandBackendOptions = {}) {
    this.#cfg = validateCommandBackendConfig(cfg);
    this.#spawner = opts.spawner ?? defaultProcessSpawner;
    this.#now = opts.now ?? (() => Date.now());
    this.#genNonce = opts.generateNonce ?? generateLaunchNonce;
  }

  async doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const exe = this.#cfg.command[0];
    if (exe.includes("/") || exe.includes("\\")) {
      const stat = await this.#spawner.statExecutable(exe);
      checks.push({ name: "command-executable", ok: stat.exists, detail: stat.detail });
    } else {
      checks.push({
        name: "command-executable",
        ok: true,
        detail: `command "${exe}" resolved via PATH`,
      });
    }
    if (this.#cfg.scrubCommand) {
      const scrubExe = this.#cfg.scrubCommand[0];
      if (scrubExe.includes("/") || scrubExe.includes("\\")) {
        const stat = await this.#spawner.statExecutable(scrubExe);
        checks.push({ name: "scrub-executable", ok: stat.exists, detail: stat.detail });
      } else {
        checks.push({
          name: "scrub-executable",
          ok: true,
          detail: `scrubCommand "${scrubExe}" resolved via PATH`,
        });
      }
    }
    return {
      backend: this.kind,
      ok: checks.every((c) => c.ok),
      checks,
    };
  }

  boot(spec: BootSpec): Promise<RunnerSandbox> {
    const pool = validatePoolName(spec.pool);
    const slot = validateSlotNumber(spec.slot);
    const nonce = this.#genNonce();
    const id = `cmd-${pool}-${slot}-${this.#now()}`;
    const argv = expandCommandTemplate(this.#cfg.command, pool, slot);
    const [cmd, ...args] = argv;
    const maxRuntimeMs = spec.maxRuntimeMs ?? this.#cfg.maxRuntimeMs ?? 6 * 60 * 60 * 1000;

    const env: Record<string, string> = {
      ...(this.#cfg.env ?? {}),
      ...(spec.env ?? {}),
      FLEET_POOL: pool,
      FLEET_SLOT: String(slot),
      FLEET_MARKER_NONCE: nonce,
      DENEXT_MARKER_NONCE: nonce,
    };

    const parser = new ProtocolParser(nonce, this.#now());
    const proc = this.#spawner.spawn({ cmd, args, env, cwd: this.#cfg.cwd });

    this.#active.set(id, { id, pool, slot, backend: this.kind, status: "running" });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
    }, maxRuntimeMs);

    const outDone = pumpLines(proc.stdout, (line) => parser.feedLine(line));
    const errDone = pumpLines(proc.stderr, (line) => parser.feedLine(line));

    const finished: Promise<SandboxResult> = Promise.all([proc.status, outDone, errDone]).then(
      ([status]) => {
        clearTimeout(timer);
        this.#active.delete(id);
        parser.markExited(
          status.code,
          timedOut ? `sandbox exceeded maxRuntimeMs (${maxRuntimeMs}ms)` : undefined,
        );
        return parser.snapshot().result!;
      },
    );

    let stdinConsumed = false;

    const sandbox: RunnerSandbox = {
      id,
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
          throw new Error(`Sandbox ${id} has already been configured or aborted`);
        }
        const phase = parser.snapshot().phase;
        if (phase === "done") {
          throw new Error(`Sandbox ${id} has already exited`);
        }
        stdinConsumed = true;
        parser.markConfigured();
        await proc.writeStdin(`${trimmed}\n`);
      },
      async abort(): Promise<void> {
        if (stdinConsumed) {
          throw new Error(`Cannot abort sandbox ${id} after configure()`);
        }
        stdinConsumed = true;
        await proc.writeStdin("ABORT\n").catch(() => {});
        await proc.closeStdin();
      },
      wait: () => finished,
      dispose: async (): Promise<void> => {
        clearTimeout(timer);
        await proc.closeStdin().catch(() => {});
        proc.kill("SIGTERM");
        this.#active.delete(id);
      },
    };

    return Promise.resolve(sandbox);
  }

  async scrub(pool: string, slot: number): Promise<ScrubReport> {
    const safePool = validatePoolName(pool);
    const safeSlot = validateSlotNumber(slot);
    if (this.#cfg.scrubCommand) {
      const [cmd, ...args] = expandCommandTemplate(this.#cfg.scrubCommand, safePool, safeSlot);
      const out = await this.#spawner.exec({
        cmd,
        args,
        env: { ...(this.#cfg.env ?? {}), FLEET_POOL: safePool, FLEET_SLOT: String(safeSlot) },
        cwd: this.#cfg.cwd,
      });
      const clean = out.code === 0 && !out.stdout.includes("VERDICT: NOT CLEAN");
      return {
        pool: safePool,
        slot: safeSlot,
        clean,
        removed: clean ? [`slot:${safePool}/${safeSlot}`] : [],
        detail: clean
          ? `scrub command succeeded (rc=0)`
          : `scrub command failed (rc=${out.code}): ${
            (out.stderr || out.stdout).trim().slice(0, 200)
          }`,
      };
    }

    const leftovers = Array.from(this.#active.values()).filter(
      (s) => s.pool === safePool && s.slot === safeSlot,
    );
    return {
      pool: safePool,
      slot: safeSlot,
      clean: leftovers.length === 0,
      removed: [],
      detail: leftovers.length === 0
        ? "no active command sandboxes for slot"
        : `${leftovers.length} active sandbox(es) still tracked for slot`,
    };
  }

  list(): Promise<readonly RunningSandboxSummary[]> {
    return Promise.resolve(Array.from(this.#active.values()));
  }
}
