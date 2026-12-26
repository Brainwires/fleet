// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The real machine behind the probes' and the CLI's injected dependencies: files, folders,
// commands (no shell, killed at their timeout), the long-lived line child (Windows' PowerShell),
// cancellable pauses, and the file systems of the state and of the service plans. Only main.ts
// uses this; everything else takes these as values, so tests never touch the machine.

import type { ProbeDeps, RunResult } from "./probes/common.ts";
import type { LineChild, WinDeps } from "./probes/windows.ts";
import type { StateFs } from "./state.ts";
import type { ApplyDeps } from "./service.ts";

const dec = new TextDecoder();

export async function readFile(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return null;
  }
}

export async function readDir(path: string): Promise<string[] | null> {
  try {
    const out: string[] = [];
    for await (const e of Deno.readDir(path)) out.push(e.name);
    return out;
  } catch {
    return null;
  }
}

export async function isDir(path: string): Promise<boolean | null> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return null;
  }
}

export async function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<RunResult | null> {
  try {
    const out = await new Deno.Command(cmd, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(timeoutMs),
    }).output();
    if (out.signal) return { code: -1, stdout: "", stderr: "", error: "timeout" };
    return { code: out.code, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return { code: -1, stdout: "", stderr: "", error: "not_found" };
    }
    if (e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError")) {
      return { code: -1, stdout: "", stderr: "", error: "timeout" };
    }
    return {
      code: -1,
      stdout: "",
      stderr: e instanceof Error ? e.message : String(e),
      error: "error",
    };
  }
}

/** A pause that resolves after `ms`, or right away (without rejecting) when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const id = setTimeout(done, ms);
    function done() {
      clearTimeout(id);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Like `sleep`, but never resolves once `signal` aborts (a timeout that was called off). */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return;
    const id = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => clearTimeout(id), { once: true });
  });
}

export function spawnLines(cmd: string, args: string[]): LineChild {
  const child = new Deno.Command(cmd, {
    args,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const enc = new TextEncoder();
  let buf = "";
  let ended = false;
  return {
    async write(line) {
      await writer.write(enc.encode(line));
    },
    async readLine() {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          return line;
        }
        if (ended) return null;
        const r = await reader.read();
        if (r.done) ended = true;
        else buf += r.value;
      }
    },
    kill() {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      writer.close().catch(() => {});
      reader.cancel().catch(() => {});
    },
  };
}

export function hostname(): string {
  try {
    return Deno.hostname();
  } catch {
    return "agent";
  }
}

export function probeDeps(log: (m: string) => void): WinDeps & ProbeDeps {
  return {
    readFile,
    readDir,
    isDir,
    run,
    now: () => Date.now(),
    log,
    hostname,
    arch: Deno.build.arch,
    spawnLines,
    delay,
  };
}

export const stateFs: StateFs = {
  readTextFile: readFile,
  writeTextFile: (path, text, mode) => Deno.writeTextFile(path, text, { mode }),
  chmod: (path, mode) => Deno.chmod(path, mode),
  rename: (from, to) => Deno.rename(from, to),
  mkdir: (path, mode) => Deno.mkdir(path, { recursive: true, mode }),
  async remove(path) {
    try {
      await Deno.remove(path);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  },
};

export function applyDeps(log: (line: string) => void): ApplyDeps {
  return {
    copyFile: (from, to) => Deno.copyFile(from, to),
    rename: (from, to) => Deno.rename(from, to),
    writeTextFile: (path, text) => Deno.writeTextFile(path, text),
    writeFile: (path, bytes) => Deno.writeFile(path, bytes),
    chmod: (path, mode) => Deno.chmod(path, mode),
    mkdir: (path, mode) => Deno.mkdir(path, { recursive: true, mode }),
    async remove(path, recursive) {
      try {
        await Deno.remove(path, { recursive });
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
    },
    async run(argv) {
      try {
        const st = await new Deno.Command(argv[0], {
          args: argv.slice(1),
          stdin: "null",
          stdout: "inherit",
          stderr: "inherit",
        }).output();
        return st.code;
      } catch {
        return null;
      }
    },
    log,
    modes: Deno.build.os !== "windows",
  };
}

/** Root on Linux/macOS; on Windows an elevated shell (`fltmc` needs one). */
export async function privileged(): Promise<boolean> {
  if (Deno.build.os === "windows") return (await run("fltmc", [], 5_000))?.code === 0;
  try {
    return Deno.uid() === 0;
  } catch {
    return false;
  }
}
