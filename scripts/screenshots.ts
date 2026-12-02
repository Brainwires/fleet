#!/usr/bin/env -S deno run --allow-read --allow-run --allow-write=docs/images
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * The README's screenshots (docs/images/*.png), taken on a GitHub-hosted macOS runner by
 * .github/workflows/screenshots.yml. Never run it on a machine someone is working on: it launches
 * the app and captures the screen.
 *
 *   deno run --allow-read --allow-run --allow-write=docs/images scripts/screenshots.ts
 *
 * Fleet needs data to show. A CI runner has no GitHub token for the watched owners, no runner pools
 * and no webhooks, so the screenshots need a mode that fills the window from built-in fixture data
 * with no network. FLEET_CONTROLS_DRY_RUN=1 is not that: it only keeps the controls from sending
 * anything, and the window still shows what the GitHub API answers. Until such a data mode exists
 * this script stops with an error instead of capturing an empty window.
 *
 * Once it exists, the steps are: launch the app in it (and with FLEET_CONTROLS_DRY_RUN=1), wait for
 * the window, capture it (`screencapture -x -l <window id>`) into docs/images/fleet-window.png, and
 * quit the app.
 */

/** The environment variable a fixture-data mode would read; checked for in the backend's source. */
const DATA_MODE_VAR = "FLEET_DEMO";
const BACKEND = new URL("../desktop/fleet.ts", import.meta.url);

/** Whether the backend has a fixture-data mode the screenshots can run in. */
async function hasDataMode(): Promise<boolean> {
  try {
    return (await Deno.readTextFile(BACKEND)).includes(DATA_MODE_VAR);
  } catch {
    return false;
  }
}

if (import.meta.main) {
  if (Deno.build.os !== "darwin") {
    console.error(
      "screenshots: macOS only (screencapture); run it through the screenshots workflow",
    );
    Deno.exit(2);
  }
  if (!(await hasDataMode())) {
    console.error(
      [
        "screenshots: Fleet has no fixture-data mode yet, so on a CI runner its window would be empty.",
        `Missing: a launch mode (e.g. ${DATA_MODE_VAR}=1) in desktop/fleet.ts that serves a built-in`,
        "snapshot (pools, running and queued jobs, events) with no GitHub token and no network.",
        "FLEET_CONTROLS_DRY_RUN=1 only disarms the controls. Nothing was captured.",
      ].join("\n"),
    );
    Deno.exit(1);
  }
  console.error(
    `screenshots: ${DATA_MODE_VAR} found, but the launch and capture steps are not written yet`,
  );
  Deno.exit(1);
}
