// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The checkout's `deno task hooks|mcp|stream`: finds Fleet's data folder for this OS
// (lib/data-dir.ts; `FLEET_DATA_DIR` overrides it), then runs the program with exactly the grants
// it documents for that folder. Arguments after the name go to the program.
//
//   deno run --no-config --allow-env=HOME,USERPROFILE,APPDATA,XDG_DATA_HOME,FLEET_DATA_DIR \
//     --allow-run=deno tools/dev-task.ts hooks|mcp|stream [args]...

import { fleetDataDir, homeDir } from "../lib/data-dir.ts";
import { SETTINGS_FILE } from "../lib/settings.ts";

/** The `deno` arguments for `task` with the data folder `data` on `os`. */
export function devTaskArgs(
  task: string,
  data: string,
  os: string,
  home: string | null,
  extra: readonly string[],
): string[] | null {
  const sep = os === "windows" ? "\\" : "/";
  if (task === "mcp") {
    return [
      "run",
      "--no-config",
      "--no-prompt",
      `--allow-read=${data}`,
      "mcp/fleet-mcp.ts",
      "--data-dir",
      data,
      ...extra,
    ];
  }
  if (task === "stream") {
    return [
      "run",
      "--no-config",
      "--no-prompt",
      `--allow-read=${data}`,
      "--allow-net=127.0.0.1",
      "mcp/fleet-stream.ts",
      "--data-dir",
      data,
      ...extra,
    ];
  }
  if (task === "hooks") {
    // On macOS the receiver reads its secret from the login keychain and checks its launchd job.
    const mac = os === "darwin";
    const reads = [
      data,
      ...(mac && home ? [`${home}/Library/LaunchAgents`] : []),
      ...(mac ? ["/Library/LaunchAgents", "/Library/LaunchDaemons"] : []),
    ];
    return [
      "run",
      "--allow-net=127.0.0.1",
      ...(mac ? ["--allow-run=/usr/bin/security"] : []),
      "--allow-env=HOME",
      `--allow-read=${reads.join(",")}`,
      `--allow-write=${data}`,
      "hooks-only.ts",
      "--settings",
      `${data}${sep}${SETTINGS_FILE}`,
      ...extra,
    ];
  }
  return null;
}

if (import.meta.main) {
  const os = Deno.build.os;
  const env = (name: string) => Deno.env.get(name);
  const data = fleetDataDir(os, env);
  const [task = "", ...extra] = Deno.args.filter((a, i) => !(i === 1 && a === "--"));
  const args = data ? devTaskArgs(task, data, os, homeDir(os, env), extra) : null;
  if (!args) {
    console.error(
      data
        ? "usage: dev-task.ts hooks|mcp|stream [args]..."
        : "no home folder: set HOME (or FLEET_DATA_DIR)",
    );
    Deno.exit(2);
  }
  const status = await new Deno.Command("deno", {
    args,
    cwd: new URL("..", import.meta.url),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  Deno.exit(status.code);
}
