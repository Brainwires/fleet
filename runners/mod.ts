// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet M4 Runners module: frozen backend contract, GitHub App authentication,
// and the `command` + `docker` runner backend adapters.

export * from "./protocol.ts";
export * from "./github-app.ts";
export * from "./backends/command.ts";
export * from "./backends/docker.ts";

import {
  CommandBackend,
  type CommandBackendConfig,
  type CommandBackendOptions,
} from "./backends/command.ts";
import {
  DockerBackend,
  type DockerBackendConfig,
  type DockerBackendOptions,
} from "./backends/docker.ts";
import type { RunnerBackend } from "./protocol.ts";

export type RunnerBackendConfig = CommandBackendConfig | DockerBackendConfig;

/** Instantiate a configured Fleet M4 runner backend (`command` or `docker`). */
export function createRunnerBackend(
  cfg: RunnerBackendConfig,
  opts: CommandBackendOptions & DockerBackendOptions = {},
): RunnerBackend {
  if (cfg.kind === "command") {
    return new CommandBackend(cfg, opts);
  }
  if (cfg.kind === "docker") {
    return new DockerBackend(cfg, opts);
  }
  throw new Error(`Unsupported runner backend kind: "${String((cfg as { kind?: unknown }).kind)}"`);
}
