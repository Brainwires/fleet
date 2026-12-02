#!/usr/bin/env bash
# Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
#
# Build, sign, notarize and staple the macOS .dmg for a release, and add it to that release's DRAFT
# on GitHub (the release workflow creates the draft from the tag). Run by hand on a Mac, from a
# clean checkout of the tag; it launches no app and never publishes the release.
#
#   scripts/release-macos.sh <vX.Y.Z | X.Y.Z> [--dry-run]
#
# Needs, from the environment (it reads no keychain itself; codesign and notarytool look the
# identity and the profile up):
#   DENEXT_CODESIGN_IDENTITY  "Developer ID Application: <Name> (<TEAMID>)"
#   DENEXT_NOTARY_PROFILE     a `xcrun notarytool store-credentials` keychain profile name
# and denext, gh (signed in, with write access to the repo), codesign, xcrun and spctl on PATH.
#
# --dry-run checks the arguments and prints every step without running any of them.

set -euo pipefail

usage() {
  echo "usage: $0 <vX.Y.Z | X.Y.Z> [--dry-run]" >&2
  exit 2
}

DRY_RUN=0
VERSION=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -*) usage ;;
    *) [[ -z "$VERSION" ]] || usage; VERSION="${arg#v}" ;;
  esac
done
[[ -n "$VERSION" ]] || usage
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || {
  echo "not a semver version: $VERSION" >&2
  exit 2
}
TAG="v$VERSION"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

case "$(uname -m)" in
  arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 2 ;;
esac
BUILT="dist/Fleet.dmg"
OUT_DIR="dist/release"
DMG="$OUT_DIR/Fleet-$ARCH-macos.dmg"
SUMS="$OUT_DIR/SHA256SUMS"

run() {
  printf '+ %s\n' "$*"
  if [[ "$DRY_RUN" -eq 0 ]]; then "$@"; fi
}

fail() {
  echo "release-macos: $*" >&2
  exit 1
}

# Preconditions (checked in a dry run too, except what needs the tools).
if [[ "$DRY_RUN" -eq 0 ]]; then
  [[ -n "${DENEXT_CODESIGN_IDENTITY:-}" ]] ||
    fail "DENEXT_CODESIGN_IDENTITY isn't set (\"Developer ID Application: <Name> (<TEAMID>)\")"
  [[ -n "${DENEXT_NOTARY_PROFILE:-}" ]] ||
    fail "DENEXT_NOTARY_PROFILE isn't set (a notarytool store-credentials profile name)"
  [[ "$(uname -s)" == "Darwin" ]] || fail "run this on macOS"
  for tool in denext gh git codesign xcrun spctl shasum; do
    command -v "$tool" >/dev/null || fail "$tool isn't on PATH"
  done
  [[ -z "$(git status --porcelain)" ]] || fail "the working tree isn't clean"
  [[ "$(git rev-parse HEAD)" == "$(git rev-parse "$TAG^{commit}" 2>/dev/null)" ]] ||
    fail "HEAD isn't $TAG: check out the tag first (git checkout $TAG)"
  gh release view "$TAG" --json isDraft --jq .isDraft | grep -qx true ||
    fail "no draft release for $TAG: push the tag and let the release workflow create it"
else
  echo "release-macos $TAG (dry run): the steps, not run"
  : "${DENEXT_CODESIGN_IDENTITY:=<DENEXT_CODESIGN_IDENTITY>}"
  : "${DENEXT_NOTARY_PROFILE:=<DENEXT_NOTARY_PROFILE>}"
fi

# 1. Build the signed, notarized app inside its .dmg: a release build, never an internal one
#    (FLEET_INTERNAL bakes this machine's local grants, lib/build-grants.ts).
run env -u FLEET_INTERNAL \
  DENEXT_CODESIGN_IDENTITY="$DENEXT_CODESIGN_IDENTITY" \
  DENEXT_NOTARY_PROFILE="$DENEXT_NOTARY_PROFILE" \
  denext task desktop:package
# The package step rewrites the tracked desktop config; put it back so the tree stays the tag's.
run git checkout -- .deno-desktop/config.json
run mkdir -p "$OUT_DIR"
run cp "$BUILT" "$DMG"

# 2. Sign, notarize and staple the .dmg itself.
run codesign --force --sign "$DENEXT_CODESIGN_IDENTITY" --timestamp "$DMG"
run xcrun notarytool submit "$DMG" --keychain-profile "$DENEXT_NOTARY_PROFILE" --wait
run xcrun stapler staple "$DMG"

# 3. Verify: Gatekeeper accepts it, the ticket is stapled.
run spctl -a -vv -t open --context context:primary-signature "$DMG"
run xcrun stapler validate "$DMG"

# 4. Add its checksum to the draft's SHA256SUMS (the workflow wrote the other platforms').
run rm -f "$SUMS"
run gh release download "$TAG" --pattern SHA256SUMS --dir "$OUT_DIR"
if [[ "$DRY_RUN" -eq 0 ]]; then
  name="$(basename "$DMG")"
  # Replace a line from an earlier run of this script, keep the rest.
  grep -v "  $name\$" "$SUMS" >"$SUMS.new" || true
  (cd "$OUT_DIR" && shasum -a 256 "$name") >>"$SUMS.new"
  mv "$SUMS.new" "$SUMS"
  cat "$SUMS"
else
  echo "+ (append \`shasum -a 256 $(basename "$DMG")\` to $SUMS, replacing an earlier line)"
fi

# 5. Upload both to the draft. It stays a draft.
run gh release upload "$TAG" "$DMG" "$SUMS" --clobber

echo
echo "The draft release $TAG has the macOS .dmg. Review it on GitHub, then publish with:"
echo "  gh release edit $TAG --draft=false"
