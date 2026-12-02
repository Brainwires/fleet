// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Which file the launcher (fleet-mcp-launch.ts) starts for a server: the release's self-contained
// bundle in `claude-plugin/dist/<name>.js` when it is there (scripts/bundle-mcp.ts builds it), else
// the source in `mcp/<name>.ts`. A checkout without dist/ (every local install) runs the source; the
// staged plugin (scripts/plugin-tree.ts: the `plugin` branch and the release archive) has both.

import { fileUrlPath } from "./paths.ts";

/** Each mode's program, without its extension: `dist/<name>.js` or `mcp/<name>.ts`. */
export const SERVERS = { fleet: "fleet-mcp", ci: "ci-mcp", stream: "fleet-stream" } as const;

/** A launcher mode. */
export type ServerMode = keyof typeof SERVERS;

/** A resolved server: its file URL, its OS path and whether it is the bundle. */
export interface ServerScript {
  readonly url: URL;
  readonly path: string;
  readonly bundled: boolean;
}

/** The candidates in order, relative to the launcher's own URL (`base`): bundle, then source. */
export function serverCandidates(mode: ServerMode, base: string | URL): URL[] {
  const name = SERVERS[mode];
  return [new URL(`../dist/${name}.js`, base), new URL(`../../mcp/${name}.ts`, base)];
}

/** The first candidate that `exists` (an OS path test), or `null` when neither is there. */
export function resolveServer(
  mode: ServerMode,
  base: string | URL,
  os: string,
  exists: (path: string) => boolean,
): ServerScript | null {
  const [bundle, source] = serverCandidates(mode, base);
  for (const [url, bundled] of [[bundle, true], [source, false]] as const) {
    const path = fileUrlPath(url, os);
    if (exists(path)) return { url, path, bundled };
  }
  return null;
}
