// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
// Fleet Monitor's controls from the Machines screen and the Settings view, run like every other
// control (lib/control-runner.ts): validate the page's request, ask in the OS's own dialog with the
// safe choice as the default, then call the hub's admin API as Fleet's actor and log it to the
// event log. Ack and "Silence 1 h" confirm first; "Add a server" mints a join token on the button
// press (the token is shown once and never logged). Machine access is injected, so the tests run it
// with fakes.

import {
  alertApiRequest,
  alertDialog,
  JOIN_TTL_S,
  type JoinToken,
  parseAlertRequest,
  parseJoinRequest,
  parseJoinToken,
} from "./alerts.ts";
import type { ConfirmFn, ControlResult } from "./control-runner.ts";
import type { HubAnswer, HubRequest } from "./deno-machines.ts";
import type { NewEvent } from "./events.ts";

/** What the monitor controls need. */
export interface AlertControlDeps {
  confirm: ConfirmFn;
  log(e: Omit<NewEvent, "at" | "user">): Promise<void>;
  /** The hub's admin API (the machines integration's stream), or `null` when it isn't set up. */
  hub: ((req: HubRequest) => Promise<HubAnswer>) | null;
  /** Who acts (`by` and `Fleet-Actor`). */
  actor?: string;
  /** Test builds: the dialog shows, nothing is sent. */
  dryRun?: boolean;
}

const NO_HUB =
  "Alerts and new servers need the machines integration pointed at a Fleet Monitor hub.";
const DRY_RUN = "Dry run (test build): nothing will be sent, whichever button you press.";
const DRY_DONE = "Dry run: nothing was sent.";
/** The hub's actor pattern (monitor-api: `Fleet-Actor`, `by`). */
const ACTOR = /^[A-Za-z0-9][\w.@+-]{0,63}$/;

/** Who acts, as the hub accepts it (`fleet` when the name doesn't fit). */
export function hubActor(actor: string | undefined): string {
  return actor && ACTOR.test(actor) ? actor : "fleet";
}

/** Ack or "Silence 1 h" end to end: the dialog, then the hub, then the event log. */
export async function runAlertControl(
  deps: AlertControlDeps,
  raw: unknown,
): Promise<ControlResult> {
  if (!deps.hub) return { ok: false, message: NO_HUB };
  const c = parseAlertRequest(raw);
  if (!c) return { ok: false, message: "That alert control isn't valid." };
  const dialog = alertDialog(c);
  const yes = await deps.confirm({
    title: "Fleet",
    message: dialog.message,
    ...(deps.dryRun ? { detail: DRY_RUN } : {}),
    buttons: [dialog.confirmLabel, "Don't"],
    defaultId: 1,
    cancelId: 1,
    kind: "info",
  });
  if (yes !== 0) return { ok: false, cancelled: true, message: "Not done." };
  if (deps.dryRun) return { ok: false, message: DRY_DONE };
  const actor = hubActor(deps.actor);
  const req = alertApiRequest(c, actor);
  const r = await deps.hub({ ...req, actor });
  const what = c.kind === "ack" ? "acknowledged" : "silenced for 1 h";
  await deps.log({
    repo: "",
    workflow: `alert ${c.rule} on ${c.host}`,
    job: null,
    url: null,
    sev: r.ok ? "info" : "bad",
    kind: "action",
    text: r.ok ? what : `${dialog.confirmLabel.toLowerCase()} failed: ${r.message}`,
  });
  if (!r.ok) return { ok: false, message: `${dialog.confirmLabel} failed. ${r.message}` };
  return { ok: true, message: `${c.rule} on ${c.host}: ${what}.` };
}

/** "Add a server": a single-use join token for an hour, with its three join lines. */
export async function runJoinToken(
  deps: Pick<AlertControlDeps, "hub" | "log" | "actor" | "dryRun">,
  raw: unknown,
): Promise<{ ok: true; token: JoinToken } | { ok: false; message: string }> {
  if (!deps.hub) return { ok: false, message: NO_HUB };
  const req = parseJoinRequest(raw);
  if (!req) {
    return {
      ok: false,
      message:
        "A server's name: letters, digits and . _ + -, at most 100, starting with a letter or digit.",
    };
  }
  if (deps.dryRun) return { ok: false, message: DRY_DONE };
  const actor = hubActor(deps.actor);
  const r = await deps.hub({
    method: "POST",
    path: "/api/monitor/v1/join-tokens",
    body: { ttlS: JOIN_TTL_S, ...(req.name ? { name: req.name } : {}) },
    actor,
  });
  const token = r.ok ? parseJoinToken(r.json) : null;
  await deps.log({
    repo: "",
    workflow: req.name ? `new server ${req.name}` : "new server",
    job: null,
    url: null,
    sev: token ? "info" : "bad",
    kind: "action",
    // Never the token itself.
    text: token
      ? `join token minted (expires ${new Date(token.expiresAt).toISOString()})`
      : `join token failed: ${r.ok ? "the hub's answer wasn't understood" : r.message}`,
  });
  if (!r.ok) return { ok: false, message: r.message };
  return token
    ? { ok: true, token }
    : { ok: false, message: "The hub's answer wasn't understood." };
}
