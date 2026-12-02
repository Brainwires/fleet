<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Installing Fleet

## Install and run

macOS (the normal way):

1. `denext task desktop:package` writes `dist/Fleet.app` and `dist/Fleet.dmg` (see
   [Packaging and signing](development.md#packaging-and-signing)).
2. Open the `.dmg` and drag Fleet to `/Applications` (or copy `dist/Fleet.app` there).
3. The app is Developer ID-signed, notarized and stapled when packaged with `DENEXT_NOTARY_PROFILE`
   (see [Packaging and signing](development.md#packaging-and-signing)), so Gatekeeper opens it on
   any Mac. A build without it is only signed: open it once with right-click → Open (or System
   Settings → Privacy & Security → Open Anyway).

The first launch shows the setup wizard ([Settings](settings.md)); after that Fleet starts in the
tray, with no window. Start at login is off until you turn it on.

From source, without installing:

```sh
denext task desktop            # export + build + open Fleet from this folder
denext task dev                # the page alone in a browser (no backend: no data)
```

Windows x86_64: `denext task desktop:package:windows` cross-packages `dist/Fleet-x64-windows.zip`
from any host (a `.zip`, not an `.msi`: WiX runs on Windows only). Unzip it anywhere and run
`Fleet-x64.exe`. It is unsigned unless a certificate is configured (see the header of
`scripts/package-windows.ts`).

`deno task …` runs the same tasks with Deno installed. Automated GUI checks use the
[dry-run mode](controls.md#dry-run-mode) on a test host, never a machine someone is working on.

## GitHub token

1. On startup the backend runs `gh auth token`, from a fixed path only (`/opt/homebrew/bin/gh` or
   `/usr/local/bin/gh` on macOS, `/usr/bin/gh` or `/usr/local/bin/gh` on Linux,
   `C:\Program Files\GitHub CLI\gh.exe` on Windows; never a `gh` from PATH). So `gh auth login` once
   and Fleet needs nothing else.
2. Else a token pasted earlier, from the extension's own secure-store namespace
   (`dev.brainwires.fleet/ext/fleet` in the OS keychain; no page can read it).
3. Else the sign-in step (the wizard's first, or the token screen once set up): run `gh auth login`
   and press "try the GitHub CLI again", or paste a fine-grained token for the owners you watch with
   read access to Actions, Administration (the organizations' self-hosted runners) and, with a
   pool-health variable, Variables. Actions "Read and write" enables the controls. It is checked
   with `GET /rate_limit` before it is stored. The wizard then shows the token's account, its scopes
   (classic and OAuth tokens) and whether the controls will work. The token screen comes back if
   GitHub later refuses the stored token.
4. "Continue without a token" runs on public data only: the pinned and allowed repos, no runners or
   pool health, GitHub controls refused, polled every 60 s visible / 5 min hidden to fit the
   60-an-hour unauthenticated limit.

The token is never logged, rendered, written to a file, or returned to the page.

## Known limits

- The macOS `.dmg` itself is unsigned (the app inside is signed and notarized).
- Windows: the build packages and launches, but the tray menu and Quit Fleet have not been verified
  by automation; check them by hand after a change there.
- Webhooks work only on macOS for now (see [docs/webhooks.md](webhooks.md)); everywhere else Fleet
  polls. The secure-store secret can't be set from the UI yet.
- Pool controls exist only with the runner scheduler integration on the machine that runs it.
- A user owner's repo-level runners aren't listed (only organizations' runners make pools).
- Runs that finished over 2 h ago are not in the agents' snapshot; older history is GitHub's.
- Usage history starts when Fleet first runs (plus what the journal and spool held); gaps while
  Fleet was closed show as gaps. A back-filled past uses today's slot counts.
- GitHub keeps job logs for its log retention (90 days by default); an older one answers 404.
