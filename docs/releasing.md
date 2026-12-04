<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Releasing Fleet

A release is a tag `vX.Y.Z` on `master` and a GitHub Release with the installers for every platform,
the Claude Code plugin archive, Fleet Monitor's `fleet-agent` and `fleet-hub` binaries, a
`SHA256SUMS` file and the version's CHANGELOG.md notes, plus Fleet Monitor's Docker images on
`ghcr.io`. It takes four steps; nothing but the images is published before the last one.

| Step | Where            | What                                                                                                                                 |
| ---- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | a clean `master` | `scripts/release.ts`: version bump, changelog roll, release commit and tag                                                           |
| 2    | GitHub Actions   | `.github/workflows/release.yml`: checks, Windows and Linux builds, Fleet Monitor's binaries, a draft release, Fleet Monitor's images |
| 3    | a Mac            | `scripts/release-macos.sh`: the signed, notarized .dmg, added to the draft                                                           |
| 4    | GitHub           | review the draft and publish it                                                                                                      |

## 1. Cut the release commit and tag

Write the release's notes under `## [Unreleased]` in CHANGELOG.md and merge them to `master`. Then,
on a clean `master`:

```sh
deno run -A scripts/release.ts X.Y.Z --dry-run   # checks and prints the plan
deno run -A scripts/release.ts X.Y.Z --push
```

It sets the version in `deno.json` (which `fleet-agent` reports), the `SERVER_VERSION` of both MCP
servers (`mcp/fleet-mcp.ts`, `mcp/ci-mcp.ts`) and of `fleet-hub` (`monitor/hub/version.ts`: its
`/health` reports it, and its install scripts download the agent of that release),
`claude-plugin/.claude-plugin/plugin.json` and both marketplace files
(`.claude-plugin/marketplace.json` and `claude-plugin/.claude-plugin/marketplace.json`), renames the
Unreleased section to `## [X.Y.Z] - YYYY-MM-DD` under a new, empty Unreleased, commits
`release: vX.Y.Z` and tags `vX.Y.Z`. It refuses a dirty tree, another branch, an existing tag or an
empty Unreleased section. Without `--push` it stops before pushing and prints the push command.

## 2. The release workflow

Pushing the tag starts `.github/workflows/release.yml`, on GitHub-hosted runners:

1. checks that the tag matches `deno.json`'s version and that CHANGELOG.md has the version's
   section;
2. runs the same checks as CI (format, lint, tests) on macOS, Windows and Linux;
3. builds the Windows `.zip` and the Linux `.tar.gz` and `.deb` (release builds: only the
   permissions every install needs are baked in);
4. stages the self-contained plugin with its MCP servers bundled (`scripts/plugin-tree.ts --bundle`)
   and packs it as the plugin archive `fleet-plugin-X.Y.Z.zip`, a marketplace folder
   (`.claude-plugin/marketplace.json` and the plugin in `fleet/`);
5. cross-compiles Fleet Monitor's binaries (`monitor/compile.sh`, `deno compile --target` on Linux
   runners): `fleet-agent-<os>-<arch>` and `fleet-hub-<os>-<arch>` for `linux-x64`, `linux-arm64`,
   `macos-x64`, `macos-arm64` and `windows-x64` (`.exe`). The names are what the hub's `install.sh`
   and `install.ps1` download (`monitor/hub/install-script.ts`);
6. creates a **draft** release for the tag with those files, a `SHA256SUMS` file and the version's
   CHANGELOG.md section as its notes (`scripts/changelog.ts`);
7. once the draft exists, builds Fleet Monitor's images for linux/amd64 and linux/arm64 (buildx,
   `monitor/hub/Dockerfile` and `monitor/agent/Dockerfile`) and pushes them as
   `ghcr.io/brainwires/fleet-hub:X.Y.Z` and `ghcr.io/brainwires/fleet-agent:X.Y.Z`, plus `:latest`
   unless the version is a pre-release (`X.Y.Z-…`). It signs in with the workflow's own token
   (`packages: write`).

Re-running the workflow updates the draft's files and notes and pushes the images again (the same
tags, rebuilt); it never touches a published release. The images are public as soon as they are
pushed, before the release is: the hub's join lines name `fleet-agent:X.Y.Z`. The first push of each
image creates its package on GitHub; make it public and link it to this repository once, in the
package's settings.

## 3. The macOS .dmg

macOS builds are signed with a Developer ID and notarized, so they are built on a Mac by hand, after
the draft exists. From a clean checkout of the tag:

```sh
git checkout vX.Y.Z
export DENEXT_CODESIGN_IDENTITY="Developer ID Application: <Name> (<TEAMID>)"
export DENEXT_NOTARY_PROFILE="<notarytool keychain profile>"
scripts/release-macos.sh vX.Y.Z --dry-run   # prints every step
scripts/release-macos.sh vX.Y.Z
```

The notary profile is one made once with `xcrun notarytool store-credentials`; the script passes its
name to `notarytool` and reads no credentials itself. The script:

1. builds the app (`denext task desktop:package`, a release build), signed and notarized;
2. signs the `.dmg`, notarizes it (`xcrun notarytool submit --wait`) and staples the ticket;
3. verifies it (`spctl` with the primary-signature context, `xcrun stapler validate`);
4. adds the `.dmg`'s SHA-256 to the draft's `SHA256SUMS`;
5. uploads the `.dmg` and `SHA256SUMS` to the draft.

It needs `denext`, `gh` (signed in, with write access to the repository), `codesign`, `xcrun` and
`spctl`, and it never publishes the release.

## 4. Publish

Open the draft on GitHub and check its files (the `.dmg`, the Windows `.zip`, the Linux `.tar.gz`
and `.deb`, the plugin archive, the ten `fleet-agent-*` and `fleet-hub-*` binaries, `SHA256SUMS`)
and its notes, and that the two images are on `ghcr.io` with the version's tag. Then publish it, on
the page or with:

```sh
gh release edit vX.Y.Z --draft=false
```

Publishing starts `.github/workflows/plugin-branch.yml`: it downloads the release's plugin archive
and commits its `fleet/` folder to the `plugin` branch (`plugin: vX.Y.Z`), which is what
`claude plugin install fleet@brainwires-fleet` installs from GitHub. Check that it ran; to redo it
for a published release, run the workflow by hand with the tag.

## Release builds and internal builds

A release build bakes only what every install needs: network access to GitHub's API and the hosts
its job logs download from, the GitHub CLI and the system programs the app uses (by absolute path),
and writes to its own data folder. It never runs a runner scheduler's programs.

An internal build (`denext task desktop:package:internal`, `FLEET_INTERNAL=1`) adds the grants a
build machine's local config asks for: its runner scheduler's commands, a webhook spool outside the
data folder and its machines service. It is never used for a release; `release-macos.sh` clears
`FLEET_INTERNAL`, and the workflow never sets it. The grants are listed in `lib/build-grants.ts`.
