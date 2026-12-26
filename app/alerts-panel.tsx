"use client";
// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet Monitor in the window: the Machines screen's Alerts panel (the hub's alerts from the
// stream, firing first, the resolved of the last day folded away, Ack and "Silence 1 h" on each
// firing alert, a failed delivery as a small warning) and the Settings view's "Add a server" (a
// join token for an hour, its three join lines with copy buttons). Presentational: the data and
// the calls come in as props, so the tests render it with fakes.

import { useEffect, useRef, useState } from "denext";
import {
  type AlertRequest,
  alertValueText,
  failedDeliveries,
  JOIN_NAME,
  joinCommandList,
  type JoinToken,
  type MonitorAlert,
} from "../lib/alerts.ts";

/** A span of time in a few characters ("4m", "1h 12m"). */
function since(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

const SEVERITY_CHIP: Readonly<Record<MonitorAlert["severity"], string>> = {
  critical: "unhealthy",
  warning: "paused",
  info: "busy",
};

function AlertRow(
  props: { a: MonitorAlert; now: number; busy?: boolean; onAlert?: (c: AlertRequest) => void },
) {
  const { a, now, onAlert, busy } = props;
  const failed = failedDeliveries(a);
  const firing = a.state === "firing";
  return (
    <li class={`al-row al-${a.state}`}>
      <span class={`chip chip-${firing ? SEVERITY_CHIP[a.severity] : "ok"}`}>
        {firing ? a.severity : "resolved"}
      </span>
      <span class="al-what" title={a.message}>
        <span class="al-rule">{a.rule}</span>
        <span class="al-key">{a.key}</span>
      </span>
      <span class="al-value">{alertValueText(a)}</span>
      <span class="al-since muted" title={new Date(a.startedAt).toISOString()}>
        {firing
          ? `since ${since(now - a.startedAt)}`
          : a.resolvedAt !== null
          ? `${since(now - a.resolvedAt)} ago`
          : ""}
      </span>
      <span class="al-flags">
        {a.silenced ? <span class="chip chip-unknown">silenced</span> : null}
        {a.flapping
          ? (
            <span class="chip chip-unknown" title="Notifications held while it flaps">
              flapping
            </span>
          )
          : null}
        {a.ackedBy ? <span class="chip chip-unknown" title={`by ${a.ackedBy}`}>acked</span> : null}
        {failed.length
          ? (
            <span
              class="al-delivery"
              role="note"
              title={failed.map((d) => `${d.channel}: ${d.error ?? "failed"}`).join("\n")}
            >
              ⚠ not delivered to {failed.map((d) => d.channel).join(", ")}
            </span>
          )
          : null}
      </span>
      {firing && onAlert
        ? (
          <span class="al-actions">
            {a.ackedBy === null
              ? (
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={busy === true}
                  onClick={() => onAlert({ kind: "ack", id: a.id, rule: a.rule, host: a.host })}
                >
                  Ack
                </button>
              )
              : null}
            {!a.silenced
              ? (
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={busy === true}
                  onClick={() => onAlert({ kind: "silence", rule: a.rule, host: a.host })}
                >
                  Silence 1 h
                </button>
              )
              : null}
          </span>
        )
        : null}
    </li>
  );
}

/** The Machines screen's alerts: firing first, the resolved folded away. */
export function AlertsPanel(
  props: {
    readonly alerts: readonly MonitorAlert[];
    readonly now: number;
    /** Whether a control command is currently in flight. */
    readonly busy?: boolean;
    /** Ack / Silence 1 h; absent: no buttons. */
    readonly onAlert?: (c: AlertRequest) => void;
  },
) {
  const firing = props.alerts.filter((a) => a.state === "firing");
  const resolved = props.alerts.filter((a) => a.state === "resolved");
  return (
    <section class="al-panel" aria-label="Alerts">
      <h2 class="al-title">
        Alerts{" "}
        <span class={`chip chip-${firing.length ? "unhealthy" : "ok"}`}>
          {firing.length ? `${firing.length} firing` : "none firing"}
        </span>
      </h2>
      {firing.length
        ? (
          <ul class="al-list">
            {firing.map((a) => (
              <AlertRow
                key={a.id}
                a={a}
                now={props.now}
                busy={props.busy}
                onAlert={props.onAlert}
              />
            ))}
          </ul>
        )
        : <p class="muted small al-none">Nothing is firing.</p>}
      {resolved.length
        ? (
          <details class="al-resolved">
            <summary>{resolved.length} resolved in the last 24 h</summary>
            <ul class="al-list">
              {resolved.map((a) => <AlertRow key={a.id} a={a} now={props.now} />)}
            </ul>
          </details>
        )
        : null}
    </section>
  );
}

// ---- Add a server ----

/** What "Add a server" asks of the backend. */
export type JoinTokenFn = (
  name: string | null,
) => Promise<{ ok: true; token: JoinToken } | { ok: false; message: string }>;

/** Explicit request state for minting a join token (never shows a stale token beside an error). */
export type AddServerRequest =
  | { readonly phase: "idle" }
  | { readonly phase: "minting" }
  | { readonly phase: "minted"; readonly token: JoinToken }
  | { readonly phase: "error"; readonly message: string };

/** Copy a line to the clipboard; the button says so for a moment (timer cleared on re-click/unmount). */
function CopyButton(props: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, []);

  const copy = async () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    try {
      await navigator.clipboard.writeText(props.text);
      if (!alive.current) return;
      setCopied(true);
      timer.current = setTimeout(() => {
        timer.current = null;
        if (alive.current) setCopied(false);
      }, 1500);
    } catch {
      if (alive.current) setCopied(false);
    }
  };
  return (
    <button
      type="button"
      class="btn btn-small"
      aria-label={`Copy the ${props.label} command`}
      onClick={() => void copy()}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/** A minted token's three join lines with copy buttons and the expiry. */
export function JoinCommands(props: { readonly token: JoinToken; readonly now: number }) {
  const t = props.token;
  const left = Math.max(0, Math.round((t.expiresAt - props.now) / 60_000));
  return (
    <div class="join-cmds">
      <p class="set-hint">
        A single-use token{t.name ? ` for ${t.name}` : ""}, valid until{" "}
        <time dateTime={new Date(t.expiresAt).toISOString()}>
          {new Date(t.expiresAt).toLocaleString()}
        </time>{" "}
        ({left} min). Run one of these on the new server; the token isn't shown again.
      </p>
      {joinCommandList(t).map((c) => (
        <div key={c.key} class="join-cmd">
          <div class="join-cmd-head">
            <span class="join-cmd-label">{c.label}</span>
            <CopyButton text={c.command} label={c.label} />
          </div>
          <pre class="set-code" tabIndex={0} aria-label={`${c.label} join command`}>
            {c.command}
          </pre>
        </div>
      ))}
    </div>
  );
}

/** Settings → Integrations → Machines: "Add a server". */
export function AddServer(props: { readonly join: JoinTokenFn; readonly now?: () => number }) {
  const [name, setName] = useState("");
  const [req, setReq] = useState<AddServerRequest>({ phase: "idle" });
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const trimmed = name.trim();
  const nameError = trimmed && !JOIN_NAME.test(trimmed)
    ? "Letters, digits and . _ + -, at most 100, starting with a letter or digit."
    : null;
  const busy = req.phase === "minting";

  const add = async () => {
    if (busy || nameError) return;
    setReq({ phase: "minting" });
    try {
      const r = await props.join(trimmed || null);
      if (!alive.current) return;
      if (r.ok) setReq({ phase: "minted", token: r.token });
      else setReq({ phase: "error", message: r.message });
    } catch (err) {
      if (!alive.current) return;
      setReq({ phase: "error", message: err instanceof Error ? err.message : String(err) });
    }
  };
  return (
    <div class="add-server">
      <div class="set-field">
        <label for="set-join-name">Server name (optional)</label>
        <input
          id="set-join-name"
          type="text"
          class="mono"
          value={name}
          disabled={busy}
          placeholder="its hostname"
          spellcheck={false}
          autocomplete="off"
          aria-invalid={nameError ? "true" : undefined}
          aria-describedby={nameError ? "set-join-name-err" : "set-join-name-hint"}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
        <p class="set-hint" id="set-join-name-hint">
          Fixes the machine's id in Fleet; without one the agent uses its hostname.
        </p>
        {nameError
          ? <p class="set-hint set-field-error" id="set-join-name-err">{nameError}</p>
          : null}
      </div>
      <button
        type="button"
        class="btn"
        disabled={busy || !!nameError}
        onClick={() => void add()}
      >
        {busy ? "Asking the hub…" : "Add a server"}
      </button>
      {req.phase === "error"
        ? <p class="set-hint set-field-error" role="alert">{req.message}</p>
        : null}
      {req.phase === "minted"
        ? <JoinCommands token={req.token} now={(props.now ?? Date.now)()} />
        : null}
    </div>
  );
}
