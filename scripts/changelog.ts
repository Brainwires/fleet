#!/usr/bin/env -S deno run --allow-read
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
/**
 * CHANGELOG.md (Keep a Changelog headings: `## [Unreleased]`, `## [x.y.z] - YYYY-MM-DD`): one
 * version's notes for its GitHub release, and the release's roll of "Unreleased" into a version.
 *
 *   deno run --allow-read scripts/changelog.ts <version> [CHANGELOG.md]   # prints that section
 */

/** A `## ` heading's name: `[0.1.0] - 2026-12-02` → `0.1.0`, `[Unreleased]` → `Unreleased`. */
function headingName(line: string): string | null {
  const m = /^##\s+\[?([^\]\s]+)\]?(?:\s+-\s+.*)?\s*$/.exec(line);
  return m ? m[1] : null;
}

/** Where a heading's body starts and ends (line indexes), or null without that heading. */
function bounds(lines: string[], match: (name: string) => boolean): [number, number] | null {
  const at = lines.findIndex((l) => {
    const name = headingName(l);
    return name !== null && match(name);
  });
  if (at < 0) return null;
  let end = at + 1;
  while (end < lines.length && !/^##\s/.test(lines[end])) end++;
  return [at, end];
}

const isUnreleased = (name: string) => name.toLowerCase() === "unreleased";

/**
 * The notes under `## [version]`, trimmed, without the link references Keep a Changelog keeps at the
 * end of the file; null when there is no such heading.
 */
export function changelogSection(text: string, version: string): string | null {
  const lines = text.split(/\r?\n/);
  const b = bounds(lines, (n) => n === version);
  if (!b) return null;
  return lines.slice(b[0] + 1, b[1])
    .filter((l) => !/^\[[^\]]+\]:\s*\S+\s*$/.test(l))
    .join("\n")
    .trim();
}

/**
 * The changelog with its Unreleased heading renamed `## [version] - date` and a new, empty
 * `## [Unreleased]` above it. Throws when there is no Unreleased heading, when it has no notes, or
 * when the version already has a heading.
 */
export function rollUnreleased(text: string, version: string, date: string): string {
  const lines = text.split("\n");
  if (bounds(lines, (n) => n === version)) throw new Error(`CHANGELOG.md already has [${version}]`);
  const b = bounds(lines, isUnreleased);
  if (!b) throw new Error("CHANGELOG.md has no `## [Unreleased]` heading");
  if (!lines.slice(b[0] + 1, b[1]).some((l) => l.trim() !== "")) {
    throw new Error("CHANGELOG.md's Unreleased section is empty: nothing to release");
  }
  lines.splice(b[0], 1, "## [Unreleased]", "", `## [${version}] - ${date}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const [version, file = "CHANGELOG.md"] = Deno.args;
  if (!version) {
    console.error("usage: changelog.ts <version> [CHANGELOG.md]");
    Deno.exit(2);
  }
  const notes = changelogSection(await Deno.readTextFile(file), version.replace(/^v/, ""));
  if (notes === null) {
    console.error(`${file} has no "## [${version}]" section`);
    Deno.exit(1);
  }
  console.log(notes);
}
