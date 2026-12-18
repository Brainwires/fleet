// Starts one of Fleet's MCP servers for the Claude Code plugin, with exactly the grants the server
// documents for THIS machine's paths:
//
//   deno run --no-config --no-prompt --allow-env=<PATH_ENV> --allow-read --allow-run=deno \
//     claude-plugin/scripts/fleet-mcp-launch.ts fleet|ci|stream [fleet-stream's filters]
//
// It resolves Fleet's data folder (scripts/paths.ts), reads Fleet's settings and the plugin's
// optional `claude-plugin.json` there, and spawns `deno` on mcp/fleet-mcp.ts (one read grant:
// the data folder and the optional spool / health / pool-state / logs / runners paths; no network,
// environment, write or subprocess) or mcp/ci-mcp.ts (its own `serverCommand`: reads its files,
// writes only the ledger, network only GitHub's API and log hosts, runs only gh), or, for a
// Monitor, mcp/fleet-stream.ts (reads the data folder, connects to 127.0.0.1 only). The server
// inherits stdio, so the client talks to it directly; this process only waits and passes on the
// exit code. Its own read grant is unscoped because the data folder is only known at run time; it
// reads two settings files and nothing else, writes nothing and has no network.
//
// From a checkout, the plugin loads in place from the marketplace added from
// `<checkout>/claude-plugin`, and the servers are `<checkout>/mcp/`. Installed from GitHub (the
// `plugin` branch) or a release archive, it is the staged plugin (scripts/plugin-tree.ts), with
// `lib/` and `mcp/` inside it and each server also bundled into one file in `dist/`
// (scripts/bundle-mcp.ts); a bundle is started when it is there (server-script.ts), with the same
// grants.

import {
  chooseSettings,
  ciServerFlags,
  fileUrlPath,
  fleetDataDir,
  fleetServerArgs,
  homeDir,
  LOCAL_CONFIG_FILE,
  machinePaths,
  parsePluginConfig,
  PLUGIN_CONFIG_FILE,
  safeGrantPath,
  SETTINGS_FILE,
  streamArgs,
} from "./paths.ts";
import { resolveServer, serverCandidates } from "./server-script.ts";

/** The ci server's module: its parser and least-privilege command (from the source or bundle). */
type CiModule = typeof import("../../mcp/ci-mcp.ts");

const OS = Deno.build.os;

function env(name: string): string | undefined {
  try {
    return Deno.env.get(name);
  } catch {
    return undefined;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(Deno.readTextFileSync(path));
  } catch {
    return null;
  }
}

function fail(msg: string): never {
  console.error(`fleet plugin: ${msg}`);
  Deno.exit(2);
}

function exists(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const which = Deno.args[0];
  if (which !== "fleet" && which !== "ci" && which !== "stream") {
    fail("usage: fleet-mcp-launch.ts fleet|ci|stream [fleet-stream's filters]");
  }
  const dataDir = fleetDataDir(OS, env);
  if (!dataDir) fail("no home folder in the environment: set FLEET_DATA_DIR to Fleet's data dir");
  if (!safeGrantPath(dataDir)) {
    fail("FLEET_DATA_DIR must not contain commas, control characters, or '..' segments");
  }
  const home = homeDir(OS, env);
  const sep = OS === "windows" ? "\\" : "/";
  const settings = chooseSettings(
    readJson(`${dataDir}${sep}${SETTINGS_FILE}`),
    readJson(`${dataDir}${sep}${LOCAL_CONFIG_FILE}`),
  );
  const cfg = parsePluginConfig(readJson(`${dataDir}${sep}${PLUGIN_CONFIG_FILE}`), home);
  const paths = machinePaths(dataDir, settings, home, OS, cfg);
  const server = resolveServer(which, import.meta.url, OS, exists);
  if (!server) {
    const tried = serverCandidates(which, import.meta.url).map((u) => fileUrlPath(u, OS));
    fail(
      `the ${which} server is missing (looked for ${tried.join(" and ")}): the plugin runs from ` +
        "a Fleet checkout or release archive. Install it with `claude plugin marketplace add " +
        "Brainwires/fleet` then `claude plugin install fleet@brainwires-fleet`, or from a " +
        "checkout with `claude plugin marketplace add <checkout>/claude-plugin`",
    );
  }
  const script = server.path;

  const denoBin = Deno.execPath();
  let argv: string[];
  if (which === "fleet") {
    argv = [denoBin, ...fleetServerArgs(paths, script)];
  } else if (which === "stream") {
    argv = [denoBin, ...streamArgs(paths, script, Deno.args.slice(1))];
  } else {
    // The ci server's own parser and least-privilege command (imported only for `ci`), from the
    // same file the server runs from: the bundle exports them too.
    const ci: CiModule = server.bundled
      ? await import(server.url.href)
      : await import("../../mcp/ci-mcp.ts");
    const parsed = ci.ciPathsFromArgs(ciServerFlags(paths, cfg.ci));
    if (typeof parsed === "string") fail(`${PLUGIN_CONFIG_FILE}: ${parsed}`);
    const cmd = ci.serverCommand(parsed, script);
    argv = [denoBin, ...cmd.slice(1)];
  }

  const child = new Deno.Command(argv[0], {
    args: argv.slice(1),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  const stop = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  };
  const signals: Deno.Signal[] = OS === "windows"
    ? ["SIGINT", "SIGBREAK"]
    : ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const s of signals) {
    try {
      Deno.addSignalListener(s, stop);
    } catch {
      // not supported here
    }
  }
  const status = await child.status;
  Deno.exit(status.code);
}

if (import.meta.main) await main();
