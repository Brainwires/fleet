<!-- Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0. -->

# Development

A denext desktop app on the Deno Desktop runtime. The backend is a desktop extension
(`desktop/fleet.ts`) that runs in the app's own Deno process, holds the GitHub token, polls the API,
receives webhooks and hands the page a plain snapshot. The page never sees the token.

```sh
denext task test      # data layer, settings, wizard, view, controls, tray, hooks and MCP tests (no network, gh or keychain)
denext task check     # deno fmt --check (Markdown included), deno lint, the tests
denext task icons     # redraw the icons/ and public/ art from lib/icons.ts
denext task export    # the static page export → out/
```

Run `denext task check` before every commit. Test fixtures are trimmed recorded API responses; no
credentials.

## Demo mode

`FLEET_DEMO=1` in the app's environment at launch fills the window from a built-in, made-up snapshot
(`lib/demo.ts`): three repos of an `acme` org with runs in progress, queued, succeeded and failed
(with the failed step), GitHub-hosted jobs and three self-hosted pools (one with every slot busy),
pool health, an event log and the Machines screen. It goes through the normal code path: the
service's GitHub client is handed a `fetch` that answers from the fixture, so the poller, the
parsers and every view run as they do on real data.

In demo mode Fleet looks for no GitHub token and shows no wizard, makes no network request (no
GitHub, webhooks, event stream or machines service), reads and writes nothing in its data folder,
posts no notifications, and its controls are dry-run (`FLEET_CONTROLS_DRY_RUN` forced on). The
window opens at launch and the status line says "demo data". `FLEET_DEMO_SCREEN=machines` opens the
Machines screen instead of the dashboard.

```sh
FLEET_DEMO=1 denext task desktop
```

The README's screenshots are taken this way on a GitHub-hosted macOS runner: the `screenshots`
workflow (run by hand) runs `scripts/screenshots.ts`, which launches Fleet in demo mode, captures
`docs/images/fleet-window.png` and `docs/images/fleet-machines.png`, and uploads them as an artifact
to review and commit. Never run that script on a machine someone is using: it takes over the screen.

## Packaging and signing

```sh
DENEXT_CODESIGN_IDENTITY="Developer ID Application: <name> (<team id>)" \
  denext task desktop:package               # dist/Fleet.app + dist/Fleet.dmg, signed (release)
DENEXT_CODESIGN_IDENTITY="…" DENEXT_NOTARY_PROFILE=<profile> \
  denext task desktop:package:internal      # the same, with the local config's grants baked in
denext task desktop:package:windows         # dist/Fleet-x64-windows.zip
```

Without `DENEXT_CODESIGN_IDENTITY` the macOS app is ad-hoc signed (local use only). Setting
`DENEXT_NOTARY_PROFILE` (a `notarytool` keychain profile) as well notarizes it; the release build is
signed, notarized and stapled (`spctl` reports "Notarized Developer ID"; the `.dmg` around it is not
itself signed). Credentials come from the environment and the keychain only, never from a file in
this repo.

## Layout

| File                                   | What                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `desktop.ts`                           | The entry: `runDesktop`, the window manager, the tray driven from the backend's snapshots                |
| `desktop/fleet.ts`                     | The `fleet` desktop extension: the service, webhooks, the page's methods and controls                    |
| `denext.config.ts`                     | Installers, tray, window, capabilities, the baked permissions                                            |
| `lib/service.ts`                       | Token lookup, scheduling (visible / hidden / back-off), notifications, persistence                       |
| `lib/poller.ts`                        | One polling round over the GitHub client; the live pool list                                             |
| `lib/github.ts`                        | The client: ETag cache, rate limit, back-off, counted requests                                           |
| `lib/backfill.ts`                      | The event log's back-fill from the webhook spool (what happened while Fleet was closed)                  |
| `lib/budget.ts`                        | The poll interval from the shared rate budget and the webhooks                                           |
| `lib/events.ts`                        | The event log: diffing successive observations, the bounded log                                          |
| `lib/hooks.ts`                         | The webhook handler (route, size, signature, dedupe) and the spool reader                                |
| `lib/deno-hooks.ts`                    | Webhooks per the settings: enable check, secret, listener, `events.jsonl`, spool tailing                 |
| `hooks-only.ts`                        | The receiver without a window (a background service, `denext task hooks`)                                |
| `lib/settings.ts`                      | The settings: schema, validation, versions, startup (file → local config → defaults), the active ones    |
| `lib/branches.ts`                      | Protected-branch rules and the repos' default branches                                                   |
| `lib/discover.ts`                      | The wizard's questions to GitHub: the token's account, scopes and orgs; an owner's repos                 |
| `lib/build-grants.ts`                  | The internal build's extra permissions, from the local config                                            |
| `lib/controls.ts`                      | The controls' guardrails and pool commands (pure)                                                        |
| `lib/control-runner.ts`                | Controls end to end: guardrails → OS dialog → GitHub or the pool script → event log                      |
| `lib/deno-pools.ts`, `local-health.ts` | The runner scheduler integration: pool commands, the watchdog's local health merged over the variable    |
| `lib/health.ts`                        | The pool-health variable's parser (`pools` by label, `hosts` by pool; docs/pool-health.md)               |
| `lib/pools.ts`                         | The pool list (grouped from runners, or from the variable), labels, runner prefixes, runner hosts        |
| `lib/classify.ts`                      | Job classification, queue ages, warnings, lane grouping                                                  |
| `lib/snapshot.ts`                      | Pool cards, summary, the page's snapshot                                                                 |
| `lib/history.ts`, `history-sources.ts` | The usage history (tiers, samples, jobs, percentiles, back-fill) and where its data comes from           |
| `lib/pool-detail.ts`                   | A pool detail screen's data: history over a range, shared machine, recent jobs and events                |
| `lib/machines.ts`, `deno-machines.ts`  | Machines: the service's documents parsed, the stream's state and trails, history; the stream client      |
| `lib/routing.ts`, `routing-runner.ts`  | Routing rules: the helper's answers, a draft; load / check / save / revert through the helper            |
| `lib/redact.ts`, `runner-logs.ts`      | Secrets out of log lines, ANSI; parsing launcher logs, scheduler lines, job log groups                   |
| `lib/deno-logs.ts`, `logs.ts`          | Bounded, redacted reads of the scheduler's logs; GitHub job logs (budgeted, cached)                      |
| `lib/notify.ts`                        | Which notifications to post, once each                                                                   |
| `lib/notifier.ts`, `tools/notifier.ts` | Fleet Notifier (macOS helper app in `notifier/`): where it lives, whether the watchdog uses it; build    |
| `lib/agent-snapshot.ts`                | The agents' `snapshot.json`, built from the poller's state                                               |
| `lib/agent-files.ts`                   | The agent files' names, shared with the MCP server                                                       |
| `lib/deno-host.ts`                     | gh, the data files, native notifications                                                                 |
| `lib/demo.ts`                          | Demo mode (`FLEET_DEMO=1`): the launch decision, the fixture, its `fetch`, machines and service deps     |
| `lib/tray-driver.ts`                   | Tray, window manager (open / close / focus, never regular), start at login                               |
| `lib/quit-guard.ts`                    | Which quits quit: the tray's Quit and the session end; any other closes to the tray                      |
| `lib/shortcuts.ts`                     | Cmd+W / Cmd+Q in the window close it (an accessory app has no menu bar)                                  |
| `app/web-panel/`                       | The in-app GitHub browser: web view adapter, browser, reveal gate, history, reopen rule, panel, menu     |
| `lib/link-status.ts`                   | A run / job link's status from the snapshot (the panel's reopen rule)                                    |
| `lib/icons.ts`, `png.ts`               | The tray and app icons, drawn in code (`denext task icons`)                                              |
| `mcp/fleet-mcp.ts`, `mcp/queries.ts`   | The read-only MCP server for agents (stdio) and its tools' answers                                       |
| `mcp/ci-mcp.ts`, `ci-tools.ts`         | The `ci` MCP server: guarded dispatch / re-run / cancel, status, logs, capacity, watches                 |
| `mcp/ci-guards.ts`, `ci-github.ts`     | Its guards and plans (pure), its GitHub access                                                           |
| `lib/ci-ledger.ts`                     | The `ci` ledger (audit log, watch notices): records, events, run owners, the tail Fleet reads            |
| `lib/stream.ts`, `stream-format.ts`    | The loopback event stream (SSE / WebSocket): filters, replay, guards, backpressure; its wire messages    |
| `lib/deno-stream.ts`                   | The stream's token file, `fleet-stream.json`, the 127.0.0.1 listener                                     |
| `mcp/fleet-stream.ts`                  | `fleet-stream`: the stream as one line per event, reconnecting with `since_seq` (for monitors)           |
| `claude-plugin/`                       | The Claude Code plugin: manifests, the MCP launcher and nudge hook (`scripts/`), the fleet-ci skill      |
| `app/`                                 | The page: `fleet-app.tsx` (state), `fleet-view.tsx`, `event-log.tsx`, `controls.tsx`, `token-screen.tsx` |
| `app/pool-detail.tsx`, `charts.tsx`    | The pool detail screen and its hand-drawn SVG charts                                                     |
| `app/machines-view.tsx`                | The Machines screen: a card per machine, sparklines, history, the comparison                             |
| `app/routing-form.tsx`                 | The routing rules' form, built from the helper's JSON Schema                                             |
| `app/log-viewer.tsx`                   | The virtualized log viewer                                                                               |
| `app/settings-view.tsx`                | The first-run wizard and the Settings view                                                               |
| `public/fonts/`                        | IBM Plex Sans / Mono (OFL), bundled                                                                      |
| `scripts/package-*.ts`                 | The packaging scripts denext generated                                                                   |
| `tests/`                               | Unit and view tests over trimmed recorded API responses                                                  |
