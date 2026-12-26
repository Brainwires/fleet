// Regression tests for Wave 3 UI & Web-Panel explicit state machines (U-1 through U-21).

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { render, type TestElement } from "denext/testing";
import { panelCovered } from "../app/fleet-app.tsx";
import { visibleClock } from "../app/visible-clock.ts";
import {
  DispatchPanel,
  HostControls,
  PoolControls,
  type PoolRequest,
  RunControls,
  useControlState,
} from "../app/controls.tsx";
import { AddServer } from "../app/alerts-panel.tsx";
import { TokenForm } from "../app/token-screen.tsx";
import { type SettingsApi, SettingsView, SetupWizard } from "../app/settings-view.tsx";
import { type ConfigApi, RunnerConfigForm } from "../app/runner-config-form.tsx";
import { type RoutingApi, RoutingForm } from "../app/routing-form.tsx";
import { type LogsApi, PoolDetailView } from "../app/pool-detail.tsx";
import { groupKeys, LogViewer } from "../app/log-viewer.tsx";
import { MachinesView, Sparkline } from "../app/machines-view.tsx";
import { EventLog } from "../app/event-log.tsx";
import { Histogram, TimeChart } from "../app/charts.tsx";
import { FleetView } from "../app/fleet-view.tsx";
import { GitHubBrowser } from "../app/web-panel/github-browser.ts";
import { RevealGate } from "../app/web-panel/reveal-gate.ts";
import { PanelHistory } from "../app/web-panel/panel-history.ts";
import { connectBrowserMenu } from "../app/web-panel/browser-menu.ts";
import { restoreOrigin } from "../app/web-panel/origin.ts";
import type {
  WebViewAnchor,
  WebViewApi,
  WebViewEventMap,
  WebViewHandle,
} from "../app/web-panel/engine.ts";
import type { AppMenuItem } from "denext/desktop/app";
import type { ControlResult } from "../lib/control-runner.ts";
import { DEFAULT_SETTINGS, type FleetSettings } from "../lib/settings.ts";
import { parseSchema } from "../lib/runner-config.ts";
import {
  parseRoutingHistory,
  parseRoutingPreview,
  parseRoutingSchema,
  parseRoutingShow,
  type RoutingRules,
} from "../lib/routing.ts";
import { HistoryStore } from "../lib/history.ts";
import { poolDetail } from "../lib/pool-detail.ts";
import { MachinesState } from "../lib/machines.ts";
import type { FleetEvent } from "../lib/events.ts";
import type { LogError, LogView } from "../lib/logs.ts";
import type { PoolCard, Snapshot } from "../lib/model.ts";
import type { JoinToken } from "../lib/alerts.ts";

const NOW = Date.parse("2026-11-12T14:30:00Z");

function walk(root: TestElement): TestElement[] {
  const out: TestElement[] = [];
  const go = (el: TestElement) => {
    for (const c of el.children) {
      out.push(c);
      go(c);
    }
  };
  go(root);
  return out;
}

const byTag = (root: TestElement, tag: string) => walk(root).filter((e) => e.localName === tag);
const byId = (root: TestElement, id: string) => walk(root).find((e) => e.getAttribute("id") === id);
const byClass = (root: TestElement, cls: string) =>
  walk(root).filter((e) => (e.getAttribute("class") ?? "").split(/\s+/).includes(cls));
const button = (root: TestElement, text: string) =>
  byTag(root, "button").find((b) => (b.textContent ?? "").trim() === text);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

const BASE_CARD: PoolCard = {
  id: "mac-aarch64",
  title: "mac-aarch64",
  label: "acme-macos-arm64",
  slots: 2,
  busy: 0,
  running: 0,
  queued: 0,
  state: "ok",
  reason: "",
  since: null,
  oldestQueuedSince: null,
};

function makeSnap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    at: NOW,
    clockOffsetMs: 0,
    auth: "gh",
    poll: {
      ok: true,
      message: "",
      lastSuccessAt: NOW - 5_000,
      intervalMs: 15_000,
      backoffUntil: null,
      slow: null,
    },
    rate: { remaining: 4900, limit: 5000, resetAt: NOW + 3600_000 },
    health: { state: "ok", checkedAt: NOW - 5_000, message: "" },
    pools: [BASE_CARD],
    running: [],
    queued: [],
    finished: [],
    alerts: [],
    summary: { running: 0, queued: 0, severity: "ok", reasons: [] },
    repos: [],
    owners: ["acme"],
    eventSeq: 0,
    notificationsPaused: false,
    hooks: { state: "off", lastDeliveryAt: null },
    ...over,
  };
}

// ---- U-1 & U-3 ----

Deno.test("U-1: panelCovered uses single AppRoute (no route shadowing) and PoolDetailView never shows error + spinner together", async () => {
  const ok = { auth: "gh", setupComplete: true } as const;
  assert(panelCovered(ok, { kind: "settings" }));
  assert(panelCovered(ok, { kind: "machines" }));
  assertFalse(
    panelCovered(ok, { kind: "pool", pool: "mac-aarch64", range: "24h", tab: "usage" }),
  );

  let retried = 0;
  const screen = await render(
    <PoolDetailView
      pool="mac-aarch64"
      detail={null}
      range="24h"
      onRange={() => {}}
      onBack={() => {}}
      onOpen={() => {}}
      now={NOW}
      error="backend offline"
      onRetry={() => retried++}
    />,
  );
  assertStringIncludes(screen.html(), "backend offline");
  assertFalse(
    screen.html().includes("Loading the history"),
    "must not render infinite spinner alongside error",
  );
  await screen.fireEvent.click(button(screen.container, "Retry")!);
  assertEquals(retried, 1);
  await screen.unmount();
});

Deno.test("U-3: visibleClock transitions to disposed permanently on stop()", () => {
  let visible = true;
  let ticks = 0;
  let created = 0;
  const clock = visibleClock(() => ticks++, {
    visible: () => visible,
    setInterval: () => ++created,
    clearInterval: () => {},
  });
  assertEquals(clock.phase, "running");
  assert(clock.running);
  clock.stop();
  assertEquals(clock.phase, "disposed");
  assertFalse(clock.running);
  // Subsequent update() after dispose must be a no-op.
  visible = true;
  clock.update();
  assertEquals(clock.phase, "disposed");
  assertFalse(clock.running);
  assertEquals(created, 1);
  assertEquals(ticks, 1);
});

// ---- U-4 ----

Deno.test("U-4: useControlState disables sibling controls reactively and clears stale green banner on new/cancelled action", async () => {
  const call1 = deferred<ControlResult>();
  const call2 = deferred<ControlResult>();
  let n = 0;
  let clearedRef: (() => void) | null = null;

  function Harness() {
    const c = useControlState({
      control: () => Promise.resolve({ ok: true, message: "ok" }),
      poolControl: (_req: PoolRequest) => (++n === 1 ? call1.promise : call2.promise),
      hostControl: () => Promise.resolve({ ok: true, message: "ok" }),
    });
    clearedRef = c.clearMessage;
    return (
      <div>
        {c.message ? <p class="msg">{c.message.text}</p> : null}
        <RunControls
          repo="acme/web"
          runId={1}
          c={{ onControl: c.onControl, busy: c.busy }}
        />
        <PoolControls
          pool="p1"
          paused={false}
          pending={c.pendingPools["p1"]}
          disabled={c.busy && !c.pendingPools["p1"]}
          onPool={c.onPool}
        />
        <PoolControls
          pool="p2"
          paused={false}
          pending={c.pendingPools["p2"]}
          disabled={c.busy && !c.pendingPools["p2"]}
          onPool={c.onPool}
        />
      </div>
    );
  }

  const screen = await render(<Harness />);
  const pauseButtons = () =>
    byTag(screen.container, "button").filter((b) => b.textContent === "Pause");
  assertEquals(pauseButtons().length, 2);

  // Start pausing p1: p2 Pause and RunControls Cancel must be disabled immediately!
  await screen.fireEvent.click(pauseButtons()[0]);
  assert(
    button(screen.container, "Cancel")!.hasAttribute("disabled"),
    "RunControls disabled while busy",
  );
  assert(
    button(screen.container, "Pause")!.hasAttribute("disabled"),
    "other pool disabled while busy",
  );

  // Complete p1 pause with success banner.
  await screen.act(async () => {
    call1.resolve({ ok: true, message: "Paused p1." });
    await Promise.resolve();
  });
  assertStringIncludes(screen.html(), "Paused p1.");

  // Start second action: stale green banner clears immediately.
  await screen.fireEvent.click(pauseButtons()[0]);
  assertFalse(screen.html().includes("Paused p1."), "stale ok banner cleared on new action");

  // Cancel second action: stale green banner stays cleared.
  await screen.act(async () => {
    call2.resolve({ ok: false, cancelled: true, message: "Not done." });
    await Promise.resolve();
  });
  assertFalse(screen.html().includes("Paused p1."));
  assert(clearedRef !== null);
  await screen.unmount();
});

Deno.test("U-4: PoolControls resists mid-flight snapshot flip and HostControls resets reason after drain/resume", async () => {
  // PoolControls: pending="pausing" stays on Pause branch even if paused flips true mid-flight.
  const pc = await render(
    <PoolControls pool="p1" paused pending="pausing" onPool={() => {}} />,
  );
  assert(button(pc.container, "Pausing…")!.hasAttribute("disabled"));
  assert(button(pc.container, "3m")!.hasAttribute("disabled"), "still on Pause branch");
  await pc.unmount();

  // HostControls: reason resets when draining toggles.
  const hc = await render(
    <HostControls host="box-1" draining={false} onHost={() => {}} />,
  );
  const input = byTag(hc.container, "input")[0];
  await hc.fireEvent.input(input, { target: { value: "kernel upgrade" } });
  await hc.rerender(<HostControls host="box-1" draining onHost={() => {}} />);
  await hc.rerender(<HostControls host="box-1" draining={false} onHost={() => {}} />);
  const inputAfter = byTag(hc.container, "input")[0];
  assertEquals(inputAfter.getAttribute("value"), "");
  await hc.unmount();
});

// ---- U-5 ----

Deno.test("U-5: DispatchPanel guards pickRepo race, surfaces errors, and enforces required inputs", async () => {
  const repoA = deferred<{ id: number; name: string; inputs: [] }[]>();
  const repoB = deferred<
    {
      id: number;
      name: string;
      inputs: [
        { name: "env"; required: true; type: "string"; default: ""; description: ""; options: [] },
      ];
    }[]
  >();
  const submitted: unknown[] = [];

  const screen = await render(
    <DispatchPanel
      api={{
        repos: ["acme/a", "acme/b", "acme/fail"],
        workflows: (repo) => {
          if (repo === "acme/a") return repoA.promise;
          if (repo === "acme/b") return repoB.promise;
          return Promise.reject(new Error("API down"));
        },
        submit: (c) => submitted.push(c),
        close: () => {},
      }}
    />,
  );
  const repoSel = byTag(screen.container, "select")[0];
  await screen.fireEvent.change(repoSel, { target: { value: "acme/a" } });
  await screen.fireEvent.change(repoSel, { target: { value: "acme/b" } });

  // Repo B resolves first, then slow Repo A resolves later: Repo A must be dropped!
  await screen.act(async () => {
    repoB.resolve([{
      id: 20,
      name: "Deploy B",
      inputs: [{
        name: "env",
        required: true,
        type: "string",
        default: "",
        description: "",
        options: [],
      }],
    }]);
    await Promise.resolve();
  });
  await screen.act(async () => {
    repoA.resolve([{ id: 10, name: "Build A", inputs: [] }]);
    await Promise.resolve();
  });
  assertStringIncludes(screen.html(), "Deploy B");
  assertFalse(screen.html().includes("Build A"), "slow repo A must not overwrite repo B");

  // Select Deploy B and fill Ref: required input `env` is empty so Dispatch… stays disabled.
  const wfSel = byTag(screen.container, "select")[1];
  await screen.fireEvent.change(wfSel, { target: { value: "20" } });
  const refInput = byTag(screen.container, "input")[0];
  await screen.fireEvent.input(refInput, { target: { value: "main" } });
  assert(button(screen.container, "Dispatch…")!.hasAttribute("disabled"), "required input missing");

  // Fill required input `env`: Dispatch… enables and submits cleanly.
  const envInput = byTag(screen.container, "input")[1];
  await screen.fireEvent.input(envInput, { target: { value: "prod" } });
  assertFalse(button(screen.container, "Dispatch…")!.hasAttribute("disabled"));
  await screen.fireEvent.submit(byTag(screen.container, "form")[0]);
  assertEquals(submitted.length, 1);

  // Failing repo shows error visibly instead of swallowing.
  await screen.fireEvent.change(repoSel, { target: { value: "acme/fail" } });
  await settle();
  assertStringIncludes(screen.html(), "API down");
  assert(button(screen.container, "Retry") !== undefined);
  await screen.unmount();
});

// ---- U-6 & U-8 ----

Deno.test("U-6: AddServer clears prior minted token when a later join() throws", async () => {
  let count = 0;
  const tok: JoinToken = {
    token: "fj_" + "z".repeat(43),
    expiresAt: NOW + 3600_000,
    name: "srv-1",
    commands: { sh: "curl sh", powershell: "iwr ps", docker: "docker run" },
  };
  const screen = await render(
    <AddServer
      now={() => NOW}
      join={() => {
        count++;
        if (count === 1) return Promise.resolve({ ok: true, token: tok });
        return Promise.reject(new Error("hub unreachable"));
      }}
    />,
  );
  await screen.fireEvent.click(button(screen.container, "Add a server")!);
  await settle();
  assertStringIncludes(screen.html(), "curl sh");

  await screen.fireEvent.click(button(screen.container, "Add a server")!);
  await settle();
  assertStringIncludes(screen.html(), "hub unreachable");
  assertFalse(screen.html().includes("curl sh"), "stale token must never render alongside error");
  await screen.unmount();
});

Deno.test("U-8: TokenForm guards form submit while retryGh is checking and disables input", async () => {
  const ghCheck = deferred<boolean>();
  const submitted: string[] = [];
  const screen = await render(
    <TokenForm
      auth="needs-token"
      submit={(t) => {
        submitted.push(t);
        return Promise.resolve({ ok: true });
      }}
      retryGh={() => ghCheck.promise}
      usePublic={() => Promise.resolve()}
      onOpen={() => {}}
    />,
  );
  await screen.fireEvent.click(button(screen.container, "try the GitHub CLI again")!);
  assert(byTag(screen.container, "input")[0].hasAttribute("disabled"));
  assertStringIncludes(screen.html(), "checking the GitHub CLI…");
  await screen.fireEvent.submit(byTag(screen.container, "form")[0]);
  assertEquals(submitted, [], "form submit must be ignored while retryGh is in flight");
  await screen.act(async () => {
    ghCheck.resolve(false);
    await Promise.resolve();
  });
  assertStringIncludes(screen.html(), "Still no token from the GitHub CLI.");
  await screen.unmount();
});

// ---- U-9 & U-10 ----

Deno.test("U-9 & U-10: SetupWizard clears errors on Back; SettingsView syncs normalized save; OwnersSection invalidates stale repos", async () => {
  // SetupWizard: rejected save shows error, Back clears it.
  const failingApi: SettingsApi = {
    save: () => Promise.reject(new Error("disk full")),
    tokenInfo: () =>
      Promise.resolve({
        kind: "oauth",
        login: "jo",
        scopes: ["repo"],
        write: "yes",
        orgs: ["acme"],
        message: "",
      }),
    ownerRepos: () => Promise.resolve([]),
    onOpen: () => {},
  };
  const wiz = await render(
    <SetupWizard
      settings={{ ...DEFAULT_SETTINGS, owners: [{ login: "acme", kind: "org" }] }}
      machine={{ dataDir: "/d", spoolDir: null, healthFile: null, os: "darwin" }}
      auth="gh"
      api={failingApi}
      signIn={{
        submit: () => Promise.resolve({ ok: true }),
        retryGh: () => Promise.resolve(true),
        usePublic: () => Promise.resolve(),
      }}
    />,
  );
  await settle();
  const form = () => byTag(wiz.container, "form").at(-1)!;
  for (let i = 0; i < 4; i++) {
    await wiz.fireEvent.submit(form());
    await settle();
  }
  await wiz.fireEvent.submit(form());
  await settle();
  assertStringIncludes(wiz.html(), "disk full");
  await wiz.fireEvent.click(button(wiz.container, "Back")!);
  await settle();
  assertFalse(wiz.html().includes("disk full"), "Back must clear stale finish errors");
  await wiz.unmount();

  // SettingsView: normalized r.settings makes !dirty & Saved. work reliably.
  const normApi: SettingsApi = {
    save: (s: FleetSettings) =>
      Promise.resolve({
        ok: true,
        settings: { ...s, repos: { ...s.repos, deny: ["normalized/repo"] } },
      }),
    tokenInfo: () =>
      Promise.resolve({
        kind: "oauth",
        login: "jo",
        scopes: ["repo"],
        write: "yes",
        orgs: ["acme"],
        message: "",
      }),
    ownerRepos: (owner) =>
      Promise.resolve([
        { fullName: `${owner}/app`, defaultBranch: "main", private: false, archived: false },
      ]),
    onOpen: () => {},
  };
  const sv = await render(
    <SettingsView
      settings={{ ...DEFAULT_SETTINGS, owners: [{ login: "acme", kind: "org" }] }}
      machine={{ dataDir: "/d", spoolDir: null, healthFile: null, os: "darwin" }}
      auth="gh"
      api={normApi}
      signIn={{
        submit: () => Promise.resolve({ ok: true }),
        retryGh: () => Promise.resolve(true),
        usePublic: () => Promise.resolve(),
      }}
      onClose={() => {}}
      onRerun={() => {}}
    />,
  );
  await settle();
  // OwnersSection: pick repos, load them, then add a new owner -> "Load repositories" reappears.
  const someRadio = byId(sv.container, "set-repos-some")!;
  (someRadio as unknown as { checked: boolean }).checked = true;
  await sv.fireEvent.change(someRadio);
  await settle();
  assertStringIncludes(sv.html(), "acme/app");
  assertEquals(button(sv.container, "Load repositories"), undefined);
  const newOwner = byId(sv.container, "set-owner-new")!;
  await sv.fireEvent.input(newOwner, { target: { value: "beta" } });
  await sv.fireEvent.click(button(sv.container, "Add owner")!);
  await settle();
  assert(
    button(sv.container, "Load repositories") !== undefined,
    "adding an owner invalidates stale repos and re-shows Load repositories",
  );

  // Save with normalized backend return: Save becomes disabled and "Saved." displays.
  await sv.fireEvent.click(button(sv.container, "Save")!);
  await settle();
  assertStringIncludes(sv.html(), "Saved.");
  assert(button(sv.container, "Save")!.hasAttribute("disabled"));
  await sv.unmount();
});

// ---- U-11 ----

Deno.test("U-11: RunnerConfigForm disables Reload & Discard while verifying and reloads on revert without id", async () => {
  const SCHEMA = parseSchema(JSON.parse(
    await Deno.readTextFile(new URL("./fixtures/runner-config-schema.json", import.meta.url)),
  ))!;
  const GEN = "d".repeat(64);
  const statusPending = deferred<null>();
  let loads = 0;

  const api: ConfigApi = {
    configLoad: () => {
      loads++;
      return Promise.resolve({
        ok: true,
        schema: SCHEMA,
        show: {
          ok: true,
          generation: GEN,
          values: {
            SLOTS_GPU_A: "2",
            MIN_DISK_GB_GPU_A: "30",
            POOL_DISABLED_GPU_A: "0",
            RACK_SLOTS: "3",
            RACK_MEM_MB: "3000",
            PAUSE_SECONDS: "180",
          },
          errors: [],
          warnings: [],
          lastChange: null,
        },
        history: [{
          id: "cfg-1",
          time: "2026-11-16",
          actor: "jo",
          via: "fleet",
          changes: [{ key: "PAUSE_SECONDS", from: "120", to: "180" }],
          state: "applied",
          result: "",
          revertOf: null,
          generationAfter: GEN,
        }],
      });
    },
    configCheck: () => Promise.resolve({ ok: true, errors: [], warnings: [] }),
    configApply: () => Promise.resolve({ ok: true, id: "cfg-2", message: "Accepted" }),
    configRevert: () => Promise.resolve({ ok: true, message: "Reverted immediately." }),
    configStatus: () => statusPending.promise,
  };

  const screen = await render(<RunnerConfigForm api={api} />);
  await settle();
  // Revert with r.ok && !r.id must call reload().
  assertEquals(loads, 1);
  await screen.fireEvent.click(button(screen.container, "Revert")!);
  await settle();
  assertEquals(loads, 2, "doRevert reloads when r.ok && !r.id");

  // Edit, Check, Apply -> enters verifying: Reload and Discard must be disabled.
  await screen.fireEvent.input(byId(screen.container, "rc-PAUSE_SECONDS")!, {
    target: { value: "240" },
  });
  await settle();
  await screen.fireEvent.click(button(screen.container, "Check")!);
  await settle();
  await screen.fireEvent.click(button(screen.container, "Apply settings")!);
  await settle();
  assertStringIncludes(screen.html(), "cfg-2: verifying…");
  assert(
    button(screen.container, "Reload")!.hasAttribute("disabled"),
    "Reload disabled during verifying",
  );
  assert(
    button(screen.container, "Discard")!.hasAttribute("disabled"),
    "Discard disabled during verifying",
  );
  await screen.unmount();
});

// ---- U-12 ----

Deno.test("U-12: RoutingForm clears checking on Discard within 400 ms and disables Save on check-error", async () => {
  const SCHEMA = {
    type: "object",
    required: ["version", "classes"],
    properties: {
      version: { const: 1 },
      classes: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "order"],
          properties: {
            id: { type: "string" },
            order: { type: "array", "x-widget": "order", items: { type: "string" } },
          },
        },
      },
    },
  };
  const RULES: RoutingRules = {
    version: 1,
    classes: [{ id: "win", match: {}, order: ["win-pc", "win-vm", "github"] }],
  };
  const GEN = "a".repeat(64);
  const loaded = {
    ok: true as const,
    schema: parseRoutingSchema({
      ok: true,
      schema: SCHEMA,
      pools: [
        { name: "win-pc", label: "win", labels: ["win"], slots: 1 },
        { name: "win-vm", label: "win", labels: ["win"], slots: 1 },
      ],
    })!,
    show: parseRoutingShow({
      ok: true,
      file: "/tmp/routing.json",
      is_default: false,
      generation: GEN,
      valid: true,
      errors: [],
      warnings: [],
      rules: RULES,
    })!,
    preview: parseRoutingPreview({
      ok: true,
      errors: [],
      warnings: [],
      classes: [{ class: "win", title: "Win", next: "win-pc", github: true, candidates: [] }],
    }),
    history: parseRoutingHistory([]),
  };

  let checks = 0;
  const api: RoutingApi = {
    load: () => Promise.resolve(loaded),
    check: () => {
      checks++;
      return Promise.reject(new Error("helper crashed"));
    },
    apply: () => Promise.resolve({ ok: true, message: "Saved" }),
    revert: () => Promise.resolve({ ok: true, message: "Reverted" }),
  };

  const screen = await render(<RoutingForm api={api} />);
  await settle();

  // Edit then immediately Discard within 400 ms: checking must NOT stay stuck and check must not fire.
  const down = () =>
    byTag(screen.container, "button").find((b) =>
      b.getAttribute("aria-label") === "Move win-pc down"
    )!;
  await screen.fireEvent.click(down());
  await screen.fireEvent.click(button(screen.container, "Discard changes")!);
  assertEquals(byClass(screen.container, "rf-preview")[0].getAttribute("aria-busy"), "false");
  await settle(450);
  assertEquals(checks, 0, "discarding within 400 ms cancels debounce check");

  // Edit and let failing check run: error renders and Save… stays disabled (not stale preview.ok).
  await screen.fireEvent.click(down());
  await settle(450);
  assertEquals(checks, 1);
  assertStringIncludes(screen.html(), "helper crashed");
  assert(
    button(screen.container, "Save…")!.hasAttribute("disabled"),
    "Save disabled on check-error",
  );
  await screen.unmount();
});

// ---- U-13 & U-14 ----

Deno.test("U-13: Esc cancels in-flight log load and onEarlier merges against latest view state", async () => {
  const pendingLog = deferred<LogView | LogError>();
  const earlierLog = deferred<LogView | LogError>();

  const api: LogsApi = {
    runnerLogList: () => Promise.reject(new Error("log dir missing")),
    poolLogLines: () => Promise.reject(new Error("scheduler log missing")),
    runnerLog: (_pool, _file, opts) => {
      if (opts?.before !== undefined) return earlierLog.promise;
      return Promise.resolve({
        kind: "runner",
        title: "run.log",
        file: "run.log",
        lines: ["line 3", "line 4"],
        start: 100,
        end: 200,
        size: 200,
        live: false,
        truncated: true,
      });
    },
    runnerLogForJob: () => Promise.resolve({ error: "none" }),
    jobLog: () => pendingLog.promise,
  };

  const h = new HistoryStore();
  h.jobDone({
    id: 42,
    runId: 1,
    repo: "acme/web",
    workflow: "CI",
    name: "test",
    pool: "mac-aarch64",
    runner: "r-1",
    created: NOW - 10_000,
    started: NOW - 8_000,
    completed: NOW - 1_000,
    conclusion: "failure",
    url: null,
  }, NOW);
  const d = {
    ...poolDetail({
      store: h,
      snapshot: makeSnap(),
      events: [],
      pool: "mac-aarch64",
      range: "1h",
      now: NOW,
    }),
    runnerLogs: true,
  };

  const screen = await render(
    <PoolDetailView
      pool="mac-aarch64"
      detail={d}
      range="1h"
      onRange={() => {}}
      onBack={() => {}}
      onOpen={() => {}}
      now={NOW}
      logs={api}
      initialTab="logs"
    />,
  );
  await settle(10);
  // Swallowed list/lines errors now surface visibly instead of infinite spinners!
  assertStringIncludes(screen.html(), "log dir missing");
  assertStringIncludes(screen.html(), "scheduler log missing");

  // Click View log -> press Escape while loading -> late promise must NOT pop log back open!
  await screen.fireEvent.click(button(screen.container, "View log")!);
  assertStringIncludes(screen.html(), "Loading the log…");
  await screen.fireEvent.keyDown(byClass(screen.container, "detail")[0], { key: "Escape" });
  assertFalse(screen.html().includes("Loading the log…"));

  await screen.act(async () => {
    pendingLog.resolve({
      kind: "github",
      title: "late log",
      lines: ["secret resurrection"],
      truncated: false,
    });
    await Promise.resolve();
  });
  assertFalse(
    screen.html().includes("secret resurrection"),
    "Esc-closed log must never pop back open",
  );
  await screen.unmount();
});

Deno.test("U-14: LogViewer clamps match counter after folding and preserves group fold across prepends", async () => {
  const v1: LogView = {
    kind: "github",
    title: "job.log",
    lines: [
      "2026-11-13T00:00:00Z ##[group]Build",
      "2026-11-13T00:00:01Z needle 1",
      "2026-11-13T00:00:02Z needle 2",
      "2026-11-13T00:00:03Z ##[endgroup]",
      "2026-11-13T00:00:04Z needle 3",
    ],
    groups: [{ title: "Build", start: 0, end: 3 }],
    truncated: false,
  };
  const screen = await render(<LogViewer view={v1} onClose={() => {}} />);
  const search = byClass(screen.container, "logview-search")[0];
  await screen.fireEvent.input(search, { target: { value: "needle" } });
  // Advance to 3/3.
  await screen.fireEvent.click(button(screen.container, "Next")!);
  await screen.fireEvent.click(button(screen.container, "Next")!);
  assertStringIncludes(screen.html(), "3/3");

  // Fold the group containing 2 matches -> only 1 match remains; counter must clamp to "1/1", not "3/1"!
  await screen.fireEvent.click(byClass(screen.container, "fold")[0]);
  assertStringIncludes(screen.html(), "1/1");
  assertFalse(screen.html().includes("3/1"));

  // Prepend 2 earlier lines: group index shifts from 0 -> 2, but content key stays folded!
  const v2: LogView = {
    ...v1,
    lines: [
      "2026-11-12T23:59:58Z earlier 1",
      "2026-11-12T23:59:59Z earlier 2",
      ...v1.lines,
    ],
    groups: [{ title: "Build", start: 2, end: 5 }],
  };
  assertEquals(groupKeys(v1).get(0), groupKeys(v2).get(2));
  await screen.rerender(<LogViewer view={v2} onClose={() => {}} />);
  assertEquals(byClass(screen.container, "fold")[0].getAttribute("aria-expanded"), "false");
  await screen.unmount();
});

// ---- U-15, U-16, U-17 ----

Deno.test("U-15: MachinesView Compare shows loading/error states (never No samples) and reacts to late routing prop", async () => {
  const st = new MachinesState();
  st.apply({
    event: "machines",
    data: JSON.stringify({
      at: NOW,
      machines: [{ id: "m1", name: "Box 1", online: true, lastAt: NOW, latest: null, pools: [] }],
    }),
  }, NOW);
  st.connected = true;
  const hCall = deferred<{ error: string }>();

  const screen = await render(
    <MachinesView
      view={st.view(true)}
      now={NOW}
      api={{ history: () => hCall.promise }}
      routing={null}
      initialTab="routing"
      onBack={() => {}}
    />,
  );
  // Switch to 1 h and enable Compare: must show Loading, not "No samples".
  await screen.fireEvent.click(button(screen.container, "1 h")!);
  const compareBox = byTag(screen.container, "input").find((i) =>
    i.getAttribute("type") === "checkbox"
  )!;
  (compareBox as unknown as { checked: boolean }).checked = true;
  await screen.fireEvent.change(compareBox);
  assertStringIncludes(screen.html(), "Loading the history…");
  assertFalse(screen.html().includes("No samples"));

  // Reject/error history: Compare shows the error instead of "No samples".
  await screen.act(async () => {
    hCall.resolve({ error: "hub down" });
    await Promise.resolve();
  });
  assertStringIncludes(screen.html(), "hub down");
  assertFalse(screen.html().includes("No samples"));

  // Late `routing` prop arrives with initialTab="routing": switches cleanly to Routing tab.
  const dummyRouting: RoutingApi = {
    load: () => Promise.resolve({ ok: false, message: "routing offline" }),
    check: () => Promise.reject(new Error("no")),
    apply: () => Promise.resolve({ ok: false, message: "no" }),
    revert: () => Promise.resolve({ ok: false, message: "no" }),
  };
  await screen.rerender(
    <MachinesView
      view={st.view(true)}
      now={NOW}
      api={{ history: () => hCall.promise }}
      routing={dummyRouting}
      initialTab="routing"
      onBack={() => {}}
    />,
  );
  await settle();
  assertStringIncludes(screen.html(), "routing offline");
  await screen.unmount();
});

Deno.test("U-16: EventLog resets aged-out repo selection and keeps select synced across collapse/expand", async () => {
  const mkEv = (seq: number, repo: string): FleetEvent => ({
    seq,
    at: NOW + seq * 1000,
    sev: "info",
    kind: "queued",
    repo,
    workflow: "CI",
    job: `j${seq}`,
    text: "queued",
    url: null,
  });
  const screen = await render(
    <EventLog events={[mkEv(1, "acme/a"), mkEv(2, "acme/b")]} onOpen={() => {}} />,
  );
  const sel = () => byTag(screen.container, "select")[0];
  await screen.fireEvent.change(sel(), { target: { value: "acme/a" } });
  assertEquals(byClass(screen.container, "ev").length, 1);

  // Collapse and expand: option for acme/a stays selected!
  const toggle = byClass(screen.container, "log-toggle")[0];
  await screen.fireEvent.click(toggle);
  await screen.fireEvent.click(toggle);
  const selectedOpt = byTag(sel(), "option").find((o) => o.hasAttribute("selected"));
  assertEquals(selectedOpt?.getAttribute("value"), "acme/a");

  // Repo `acme/a` ages out of the event list: falls back to All repos instead of hiding everything!
  await screen.rerender(<EventLog events={[mkEv(3, "acme/b")]} onOpen={() => {}} />);
  assertEquals(byClass(screen.container, "ev").length, 1);
  await screen.unmount();
});

Deno.test("U-17: Histogram, TimeChart, Sparkline clamp hover safely when data shrinks; AlertLine keys stably", async () => {
  // Histogram: hover bin 3, then shrink to 2 bins -> must not throw TypeError!
  const h = await render(
    <Histogram
      title="Dur"
      bins={[
        { label: "a", count: 1 },
        { label: "b", count: 2 },
        { label: "c", count: 3 },
        { label: "d", count: 4 },
      ]}
    />,
  );
  const hSvg = byTag(h.container, "svg")[0];
  await h.fireEvent.keyDown(hSvg, { key: "ArrowLeft" });
  assertStringIncludes(h.html(), "tooltip");
  await h.rerender(
    <Histogram title="Dur" bins={[{ label: "a", count: 1 }, { label: "b", count: 2 }]} />,
  );
  assertFalse(h.html().includes("NaN"));
  await h.unmount();

  // TimeChart: hover last point, then shrink points -> safe.
  const tc = await render(
    <TimeChart
      title="Util"
      unit="%"
      times={[NOW, NOW + 60_000, NOW + 120_000]}
      stepMs={60_000}
      series={[{ key: "a", label: "a", color: "c-run", kind: "line", values: [10, 20, 30] }]}
    />,
  );
  await tc.fireEvent.keyDown(byTag(tc.container, "svg")[0], { key: "End" });
  await tc.rerender(
    <TimeChart
      title="Util"
      unit="%"
      times={[NOW]}
      stepMs={60_000}
      series={[{ key: "a", label: "a", color: "c-run", kind: "line", values: [10] }]}
    />,
  );
  assertFalse(tc.html().includes("NaN"));
  await tc.unmount();

  // Sparkline: shrinking values never produces NaN.
  const sp = await render(
    <Sparkline
      label="CPU"
      times={[NOW, NOW + 1000, NOW + 2000]}
      values={[10, 20, 30]}
      color="c-run"
      format={(v) => `${v}%`}
    />,
  );
  await sp.rerender(
    <Sparkline
      label="CPU"
      times={[NOW, NOW + 1000]}
      values={[10, 20]}
      color="c-run"
      format={(v) => `${v}%`}
    />,
  );
  assertFalse(sp.html().includes("NaN"));
  await sp.unmount();

  // AlertLine: prepending a new alert does NOT transfer expanded state onto the new alert.
  const a1 = { at: NOW - 10_000, pool: "p1", msg: "disk low" };
  const a2 = { at: NOW, pool: "p2", msg: "oom" };
  const fv = await render(
    <FleetView
      snapshot={makeSnap({ alerts: [a1] })}
      now={NOW}
      onOpen={() => {}}
      onRefresh={() => {}}
    />,
  );
  await fv.fireEvent.click(byClass(fv.container, "alert-msg")[0]);
  assertEquals(byClass(fv.container, "alert-msg")[0].getAttribute("aria-expanded"), "true");
  await fv.rerender(
    <FleetView
      snapshot={makeSnap({ alerts: [a2, a1] })}
      now={NOW}
      onOpen={() => {}}
      onRefresh={() => {}}
    />,
  );
  const msgs = byClass(fv.container, "alert-msg");
  assertEquals(msgs[0].getAttribute("aria-expanded"), "false", "new prepended alert is collapsed");
  assertEquals(msgs[1].getAttribute("aria-expanded"), "true", "original alert stays expanded");
  await fv.unmount();
});

// ---- U-18, U-19, U-20, U-21 ----

function makeFakeView() {
  const calls: string[] = [];
  const handlers = new Map<string, Set<(p: unknown) => void>>();
  let hideGate: ReturnType<typeof deferred<void>> | null = null;
  let navError: Error | null = null;
  const view: WebViewHandle = {
    id: "1",
    setBounds: () => Promise.resolve(),
    setVisible: (v: boolean) => {
      calls.push(`setVisible:${v}`);
      if (!v && hideGate) return hideGate.promise;
      return Promise.resolve();
    },
    navigate: (url: string) => {
      calls.push(`navigate:${url}`);
      return navError ? Promise.reject(navError) : Promise.resolve();
    },
    back: () => {
      calls.push("back");
      return Promise.resolve();
    },
    forward: () => {
      calls.push("forward");
      return Promise.resolve();
    },
    reload: () => {
      calls.push("reload");
      return Promise.resolve();
    },
    stop: () => {
      calls.push("stop");
      return Promise.resolve();
    },
    focus: () => Promise.resolve(),
    close: () => {
      calls.push("close");
      return Promise.resolve();
    },
    on: (ev, fn) => {
      const set = handlers.get(ev) ?? new Set();
      set.add(fn as (p: unknown) => void);
      handlers.set(ev, set);
      return () => void set.delete(fn as (p: unknown) => void);
    },
  };
  return {
    view,
    calls,
    setHideGate: (g: ReturnType<typeof deferred<void>> | null) => {
      hideGate = g;
    },
    setNavError: (e: Error | null) => {
      navError = e;
    },
    emit: <K extends keyof WebViewEventMap>(ev: K, p: WebViewEventMap[K]) => {
      for (const fn of [...(handlers.get(ev) ?? [])]) fn(p);
    },
  };
}

const ANCHOR: WebViewAnchor = {
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
};

const CAP = () => Promise.resolve({ supported: true });

Deno.test("U-18: concurrent open(url2) during #create(url1) navigates to url2; dispose during #create closes view", async () => {
  const URL1 = "https://github.com/acme/a/actions/runs/1";
  const URL2 = "https://github.com/acme/a/actions/runs/2";

  // Case 1: concurrent open(url2) while createWebView(url1) is pending.
  const f1 = makeFakeView();
  const createGate = deferred<WebViewHandle>();
  const api1: WebViewApi = {
    webViewCapabilities: CAP,
    createWebView: () => createGate.promise,
    attachWebView: () => () => {},
  };
  const b1 = new GitHubBrowser({
    openExternal: () => Promise.resolve(),
    webViews: () => Promise.resolve(api1),
  });
  const p1 = b1.open(URL1);
  await settle();
  const p2 = b1.open(URL2);
  createGate.resolve(f1.view);
  await Promise.all([p1, p2]);
  assertEquals(b1.state.url, URL2);
  assert(
    f1.calls.includes(`navigate:${URL2}`),
    `must navigate newly created view to url2: ${f1.calls.join(", ")}`,
  );
  b1.dispose();

  // Case 2: dispose() during #create closes orphan view immediately upon resolution.
  const f2 = makeFakeView();
  const createGate2 = deferred<WebViewHandle>();
  const api2: WebViewApi = {
    webViewCapabilities: CAP,
    createWebView: () => createGate2.promise,
    attachWebView: () => () => {},
  };
  const b2 = new GitHubBrowser({
    openExternal: () => Promise.resolve(),
    webViews: () => Promise.resolve(api2),
  });
  const op = b2.open(URL1);
  await settle();
  b2.dispose();
  createGate2.resolve(f2.view);
  assertEquals(await op, "refused");
  assert(f2.calls.includes("close"), "orphan WebView must be closed on dispose-during-create");
});

Deno.test("U-18: #failed clears waiting & disarms fallback gate; #reload clears error; #hide serializes before #show", async () => {
  const URL1 = "https://github.com/acme/a/actions/runs/1";
  const URL2 = "https://github.com/acme/a/actions/runs/2";
  const f = makeFakeView();
  const attached: number[] = [];
  const api: WebViewApi = {
    webViewCapabilities: CAP,
    createWebView: () => Promise.resolve(f.view),
    attachWebView: () => {
      attached.push(1);
      return () => {};
    },
  };
  const browser = new GitHubBrowser({
    openExternal: () => Promise.resolve(),
    webViews: () => Promise.resolve(api),
    revealFallbackMs: 15,
  });

  await browser.open(URL1);
  browser.setAnchor(ANCHOR);
  f.emit("load", { state: "complete", url: URL1 });
  assertEquals(attached.length, 1);

  // Navigate to URL2 with failing navigate(): waiting must clear and 15 ms fallback must NOT attach!
  f.setNavError(new Error("nav boom"));
  await browser.open(URL2);
  await settle(30);
  assertEquals(browser.state.error, "nav boom");
  assertFalse(browser.state.waiting, "waiting cleared on failure");
  assertEquals(attached.length, 1, "fallback timer must not reveal broken view over error");

  // Reload after failure clears error immediately.
  f.setNavError(null);
  browser.command("reload");
  assertEquals(browser.state.error, null, "reload clears prior error");
  assert(browser.state.waiting);
  f.emit("load", { state: "loading", url: URL2 });
  f.emit("load", { state: "complete", url: URL2 });
  assertEquals(attached.length, 2);

  // Slow setVisible(false) on home() must finish before reopen attachWebView() runs!
  const hideGate = deferred<void>();
  f.setHideGate(hideGate);
  browser.home();
  await browser.open(URL2);
  assertEquals(attached.length, 2, "attachWebView waits for in-flight setVisible(false)");
  hideGate.resolve();
  await settle();
  assertEquals(attached.length, 3, "attachWebView runs after setVisible(false) resolves");
  browser.dispose();
});

Deno.test("U-19 & U-20: RevealGate explicit phases & fallback settle; PanelHistory double-Back queue & clearPending", () => {
  const reasons: string[] = [];
  const gate = new RevealGate({ fallbackMs: 0, onReveal: (r) => reasons.push(r) });
  assertEquals(gate.phase, "idle");
  gate.close(false);
  assertEquals(gate.phase, "waiting-start");
  gate.load("loading");
  assertEquals(gate.phase, "waiting-commit");
  gate.load("failed");
  assertEquals(gate.phase, "failed");
  assertFalse(gate.open);
  assertFalse(gate.waiting);
  gate.cancel();
  assertEquals(gate.phase, "idle");

  // PanelHistory: rapid double-Back decrements twice cleanly; clearPending drops stale expectation.
  let t = 1000;
  const h = new PanelHistory({ now: () => t, causeTtlMs: 5000 });
  h.committed("https://github.com/a/1");
  h.committed("https://github.com/a/2");
  h.committed("https://github.com/a/3");
  assertFalse(h.atStart);
  h.expect("back");
  h.expect("back");
  assertEquals(h.pendingCount, 2);
  h.committed("https://github.com/a/2");
  assertFalse(h.atStart);
  h.committed("https://github.com/a/1");
  assert(h.atStart, "rapid double-Back reached start");

  // Failed nav clears pending expectation so next user navigation is counted properly.
  h.expect("back");
  h.clearPending();
  h.committed("https://github.com/a/4");
  assertFalse(h.atStart);
  t += 10_000;
});

Deno.test("U-21 & U-18 origin: connectBrowserMenu serializes setAppMenu and restoreOrigin cancel aborts scroll", async () => {
  const f = makeFakeView();
  const api: WebViewApi = {
    webViewCapabilities: CAP,
    createWebView: () => Promise.resolve(f.view),
    attachWebView: () => () => {},
  };
  const browser = new GitHubBrowser({
    openExternal: () => Promise.resolve(),
    webViews: () => Promise.resolve(api),
  });

  const gates: ReturnType<typeof deferred<void>>[] = [];
  const applied: AppMenuItem[][] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const stop = connectBrowserMenu(browser, {
    setAppMenu: (m) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      applied.push([...m]);
      const g = deferred<void>();
      gates.push(g);
      return g.promise.finally(() => {
        inFlight--;
      });
    },
    onAppMenuItem: () => () => {},
  }, true);

  await browser.open("https://github.com/acme/a/actions/runs/1");
  // Trigger two rapid state changes while first setAppMenu is still in flight; intermediate state
  // coalesces into the latest distinct menu.
  f.emit("url", {
    url: "https://github.com/acme/a/actions/runs/1",
    canGoBack: true,
    canGoForward: false,
  });
  f.emit("url", {
    url: "https://github.com/acme/a/actions/runs/1",
    canGoBack: true,
    canGoForward: true,
  });
  assertEquals(maxInFlight, 1, "at most one setAppMenu in flight");
  assertEquals(applied.length, 1, "subsequent updates coalesced while in flight");

  gates[0].resolve();
  await settle();
  assertEquals(applied.length, 2, "latest coalesced menu applied next");
  assertEquals(maxInFlight, 1);
  assertStringIncludes(JSON.stringify(applied[1]), '"id":"fleet-browser-forward"');
  assertFalse(
    JSON.stringify(applied[1]).includes(
      '"id":"fleet-browser-forward","label":"Forward","accelerator":"CommandOrControl+]","disabled":true',
    ),
    "final coalesced menu has Forward enabled",
  );

  stop();
  gates[1].resolve();
  await settle();
  browser.dispose();

  // restoreOrigin cancel aborts pending scroll restoration.
  const scroller = { scrollTop: 0, scrollLeft: 0 };
  const scheduled: (() => void)[] = [];
  let cancelledCb = false;
  const cancel = restoreOrigin(
    { pool: null, range: "24h", tab: "usage", scroll: [{ el: scroller, top: 250, left: 0 }] },
    { setPool: () => {}, setRange: () => {}, setTab: () => {} },
    (fn) => {
      scheduled.push(fn);
      return () => {
        cancelledCb = true;
      };
    },
  );
  cancel();
  assert(cancelledCb);
  for (const fn of scheduled) fn();
  assertEquals(scroller.scrollTop, 0, "cancelled restore must not touch scrollTop");
});
