// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// The agent installers the hub serves at /install.sh and /install.ps1, and the three join lines a
// join token comes with (docs/monitor.md "Adding a machine"). Each script downloads the
// `fleet-agent-<os>-<arch>` of the hub's own release from GitHub, checks it against that release's
// SHA256SUMS, then runs `join` with the token and `install --yes`. Plain POSIX sh and PowerShell 5.1,
// nothing else assumed but curl or wget and sha256sum or shasum. The hub's URL and the token travel
// on the command line, never inside the script, so the script is the same for everyone.

const REPO = "Brainwires/fleet";
const IMAGE = "ghcr.io/brainwires/fleet-agent";

/** The release's download folder for a version. */
export const releaseBase = (version: string): string =>
  `https://github.com/${REPO}/releases/download/v${version}`;

export function installSh(version: string): string {
  return `#!/bin/sh
# Fleet agent installer (served by fleet-hub ${version}).
# Usage: curl -fsSL <hub>/install.sh | sudo sh -s -- --hub <hub url> --join <token> [--name <id>] [--allow-http]
set -eu
VERSION="${version}"
HUB=""; JOIN=""; NAME=""; ALLOW_HTTP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hub) HUB="$2"; shift 2 ;;
    --join) JOIN="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --allow-http) ALLOW_HTTP=1; shift ;;
    *) echo "install.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$HUB" ] || [ -z "$JOIN" ]; then
  echo "install.sh: --hub <url> and --join <token> are required" >&2; exit 2
fi
case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=macos ;;
  *) echo "install.sh: unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;;
  aarch64|arm64) ARCH=aarch64 ;;
  *) echo "install.sh: unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
ASSET="fleet-agent-$OS-$ARCH"
BASE="${releaseBase("$VERSION")}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else echo "install.sh: curl or wget is needed" >&2; exit 1
  fi
}
echo "Downloading $ASSET $VERSION..."
fetch "$BASE/$ASSET" "$TMP/$ASSET"
fetch "$BASE/SHA256SUMS" "$TMP/SHA256SUMS"
EXPECTED="$(grep -E "[ *]$ASSET\\$" "$TMP/SHA256SUMS" | head -n 1 | cut -d ' ' -f 1)"
if command -v sha256sum >/dev/null 2>&1; then ACTUAL="$(sha256sum "$TMP/$ASSET" | cut -d ' ' -f 1)"
else ACTUAL="$(shasum -a 256 "$TMP/$ASSET" | cut -d ' ' -f 1)"
fi
if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "install.sh: checksum mismatch for $ASSET (expected '$EXPECTED', got '$ACTUAL')" >&2; exit 1
fi
chmod 755 "$TMP/$ASSET"
set -- join --hub "$HUB" --token "$JOIN"
[ -n "$NAME" ] && set -- "$@" --name "$NAME"
[ -n "$ALLOW_HTTP" ] && set -- "$@" --allow-http
"$TMP/$ASSET" "$@"
"$TMP/$ASSET" install --yes
`;
}

export function installPs1(version: string): string {
  return `# Fleet agent installer (served by fleet-hub ${version}). PowerShell 5.1 or newer, as Administrator.
# Usage: iwr -useb <hub>/install.ps1 | iex; Install-FleetAgent -Hub <hub url> -Join <token> [-Name <id>] [-AllowHttp]
function Install-FleetAgent {
  param(
    [Parameter(Mandatory = $true)][string]$Hub,
    [Parameter(Mandatory = $true)][string]$Join,
    [string]$Name = "",
    [string]$Version = "${version}",
    [switch]$AllowHttp
  )
  $ErrorActionPreference = "Stop"
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64") { throw "install.ps1: unsupported architecture: $env:PROCESSOR_ARCHITECTURE" }
  $asset = "fleet-agent-windows-x86_64.exe"
  $base = "${releaseBase("$Version")}"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("fleet-agent-" + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading $asset $Version..."
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile (Join-Path $tmp $asset)
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS")
    $line = Get-Content (Join-Path $tmp "SHA256SUMS") | Where-Object { $_ -match "[ *]$([regex]::Escape($asset))$" } | Select-Object -First 1
    if (-not $line) { throw "install.ps1: $asset is not in SHA256SUMS" }
    $expected = ($line -split "\\s+")[0].ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $asset)).Hash.ToLower()
    if ($expected -ne $actual) { throw "install.ps1: checksum mismatch for $asset" }
    $exe = Join-Path $tmp $asset
    $joinArgs = @("join", "--hub", $Hub, "--token", $Join)
    if ($Name) { $joinArgs += @("--name", $Name) }
    if ($AllowHttp) { $joinArgs += "--allow-http" }
    & $exe @joinArgs
    if ($LASTEXITCODE -ne 0) { throw "install.ps1: fleet-agent join failed ($LASTEXITCODE)" }
    & $exe install --yes
    if ($LASTEXITCODE -ne 0) { throw "install.ps1: fleet-agent install failed ($LASTEXITCODE)" }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}
`;
}

export interface JoinCommands {
  readonly sh: string;
  readonly powershell: string;
  readonly docker: string;
}

/** The three join lines for a token. */
export function joinCommands(publicUrl: string, token: string, version: string): JoinCommands {
  return {
    sh: `curl -fsSL ${publicUrl}/install.sh | sudo sh -s -- --hub ${publicUrl} --join ${token}`,
    powershell:
      `iwr -useb ${publicUrl}/install.ps1 | iex; Install-FleetAgent -Hub ${publicUrl} -Join ${token}`,
    docker:
      `docker run -d --name fleet-agent --restart unless-stopped --pid host --network host -v /:/host:ro -v fleet-agent:/var/lib/fleet-agent ${IMAGE}:${version} --root /host --hub ${publicUrl} --join ${token}`,
  };
}
