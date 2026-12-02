// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The release's CHANGELOG.md handling (scripts/changelog.ts): one version's notes for the GitHub
// release, and the roll of Unreleased into a dated version. Pure string functions.

import { assertEquals, assertThrows } from "@std/assert";
import { changelogSection, rollUnreleased } from "../scripts/changelog.ts";

const TEXT = `# Changelog

## [Unreleased]

### Added

- the thing

## [0.1.0] - 2026-12-01

- first

[Unreleased]: https://github.com/Brainwires/fleet/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Brainwires/fleet/releases/tag/v0.1.0
`;

Deno.test("a version's section, without the link references", () => {
  assertEquals(changelogSection(TEXT, "0.1.0"), "- first");
  assertEquals(changelogSection(TEXT, "Unreleased"), "### Added\n\n- the thing");
  assertEquals(changelogSection(TEXT, "0.2.0"), null);
});

Deno.test("rolling Unreleased into a dated version under a new, empty Unreleased", () => {
  const rolled = rollUnreleased(TEXT, "0.2.0", "2026-12-02");
  assertEquals(changelogSection(rolled, "0.2.0"), "### Added\n\n- the thing");
  assertEquals(changelogSection(rolled, "Unreleased"), "");
  assertEquals(changelogSection(rolled, "0.1.0"), "- first");
  assertEquals(rolled.split("\n").slice(2, 5), ["## [Unreleased]", "", "## [0.2.0] - 2026-12-02"]);
});

Deno.test("rolling refuses an existing version, an empty or a missing Unreleased", () => {
  assertThrows(() => rollUnreleased(TEXT, "0.1.0", "2026-12-02"), Error, "already has");
  const empty = "# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-12-01\n\n- first\n";
  assertThrows(() => rollUnreleased(empty, "0.2.0", "2026-12-02"), Error, "empty");
  assertThrows(
    () => rollUnreleased("# Changelog\n", "0.2.0", "2026-12-02"),
    Error,
    "no `## [Unreleased]`",
  );
});
