#!/usr/bin/env -S deno run --allow-read --allow-run --allow-write=docs/images
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * The README's screenshots (docs/images/*.png), taken on a GitHub-hosted macOS runner by
 * .github/workflows/screenshots.yml. Never run it on a machine someone is working on: it launches
 * the app and captures the screen.
 *
 *   deno run --allow-read --allow-run --allow-write=docs/images scripts/screenshots.ts
 *
 * Fleet runs in demo mode (FLEET_DEMO=1, lib/demo.ts): a built-in snapshot, no GitHub token, no
 * network, nothing written to its data folder, controls dry-run. For each screen this script
 * launches the app from source (`<this deno> task desktop`, with FLEET_DEMO_SCREEN choosing the
 * screen), waits for the window (CoreGraphics' window list, through `osascript`), lets it render,
 * captures it (`screencapture -x -o -l <window id>`; the whole screen if no window is found), and
 * stops the app and every process it started.
 */

/** The screens: the file each is saved to and the FLEET_DEMO_SCREEN that opens it. */
const SHOTS = [
  { file: "docs/images/fleet-window.png", screen: "main" },
  { file: "docs/images/fleet-machines.png", screen: "machines" },
] as const;
/** The first launch builds the page and fetches dependencies: allow it time. */
const WINDOW_WAIT_MS = 8 * 60_000;
/** After the window shows: the first poll (instant in demo mode) and the page's first render. */
const SETTLE_MS = 10_000;

const ROOT = new URL("../", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A program's stdout, or `""` when it fails. */
async function output(cmd: string, args: string[]): Promise<string> {
  try {
    const r = await new Deno.Command(cmd, { args, stdout: "piped", stderr: "null" }).output();
    return r.success ? new TextDecoder().decode(r.stdout) : "";
  } catch {
    return "";
  }
}

/** `pid` and every process under it. */
async function processTree(pid: number): Promise<number[]> {
  const all = [pid];
  for (let i = 0; i < all.length; i++) {
    const kids = (await output("pgrep", ["-P", String(all[i])])).split("\n").map(Number);
    for (const k of kids) if (k > 0 && !all.includes(k)) all.push(k);
  }
  return all;
}

interface WindowInfo {
  readonly id: number;
  readonly pid: number;
  readonly layer: number;
  readonly w: number;
  readonly h: number;
}

/** CoreGraphics' on-screen windows (owner pid and bounds need no Screen Recording permission). */
const LIST_WINDOWS = `
ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
JSON.stringify(list.map((w) => ({
  id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, layer: w.kCGWindowLayer,
  w: w.kCGWindowBounds.Width, h: w.kCGWindowBounds.Height,
})));
`;

async function windows(): Promise<WindowInfo[]> {
  try {
    return JSON.parse(await output("osascript", ["-l", "JavaScript", "-e", LIST_WINDOWS]) || "[]");
  } catch {
    return [];
  }
}

/** The app's main window: the largest normal window one of its processes owns. */
async function appWindow(pids: readonly number[]): Promise<number | null> {
  const mine = (await windows()).filter((w) =>
    pids.includes(w.pid) && w.layer === 0 && w.w >= 400 && w.h >= 300
  ).sort((a, b) => b.w * b.h - a.w * a.h);
  return mine[0]?.id ?? null;
}

async function capture(file: string, screen: string): Promise<void> {
  const app = new Deno.Command(Deno.execPath(), {
    args: ["task", "desktop"],
    cwd: ROOT,
    env: { FLEET_DEMO: "1", FLEET_DEMO_SCREEN: screen, FLEET_CONTROLS_DRY_RUN: "1" },
    stdin: "null",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  let pids = [app.pid];
  try {
    let id: number | null = null;
    const until = Date.now() + WINDOW_WAIT_MS;
    while (id === null && Date.now() < until) {
      await sleep(2_000);
      pids = await processTree(app.pid);
      id = await appWindow(pids);
    }
    await sleep(SETTLE_MS);
    // The window may have been replaced (a reopen): look again.
    id = await appWindow(await processTree(app.pid)) ?? id;
    const args = id === null ? ["-x", file] : ["-x", "-o", "-l", String(id), file];
    if (id === null) console.warn(`screenshots: no Fleet window found; capturing the screen`);
    const shot = await new Deno.Command("screencapture", { args, cwd: ROOT }).output();
    if (!shot.success) throw new Error(`screencapture failed for ${file}`);
    console.log(`screenshots: ${file}${id === null ? " (whole screen)" : ` (window ${id})`}`);
  } finally {
    pids = [...new Set([...pids, ...await processTree(app.pid)])];
    for (const pid of pids.reverse()) {
      try {
        Deno.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    await Promise.race([app.status, sleep(10_000)]);
    for (const pid of pids) {
      try {
        Deno.kill(pid, "SIGKILL");
      } catch {
        // Gone.
      }
    }
  }
}

if (import.meta.main) {
  if (Deno.build.os !== "darwin") {
    console.error(
      "screenshots: macOS only (screencapture); run it through the screenshots workflow",
    );
    Deno.exit(2);
  }
  await Deno.mkdir(new URL("../docs/images/", import.meta.url), { recursive: true });
  for (const s of SHOTS) {
    await capture(s.file, s.screen);
    // Fleet is single-instance: let the last one go before the next launch.
    await sleep(3_000);
  }
}
