// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// Fleet Monitor in the window: the Machines screen's Alerts panel (firing first with Ack and
// Silence 1 h, the resolved folded away, a failed delivery as a warning), a machine whose agent
// sends no CPU percentage or memory yet ("—", no crash), and "Add a server" (the name checked, the
// three join lines with copy buttons and the expiry). Rendered with denext/testing; no network.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { render, type TestElement } from "denext/testing";
import { AddServer, AlertsPanel, JoinCommands } from "../app/alerts-panel.tsx";
import { MachinesView } from "../app/machines-view.tsx";
import { type AlertRequest, type JoinToken, type MonitorAlert, parseAlert } from "../lib/alerts.ts";
import { MachinesState } from "../lib/machines.ts";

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
const buttons = (root: TestElement, text: string) =>
  walk(root).filter((b) => b.localName === "button" && (b.textContent ?? "").trim() === text);

const NOW = 1_800_000_000_000;
const alert = (over: Record<string, unknown>): MonitorAlert =>
  parseAlert({
    id: 1,
    rule: "disk-90",
    host: "web-1",
    key: "web-1/root",
    state: "firing",
    severity: "warning",
    metric: "disk.usedPct",
    value: 93.2,
    message: "web-1: disk root used % 93.2 > 90 for 300 s",
    startedAt: NOW - 12 * 60_000,
    resolvedAt: null,
    ackedBy: null,
    ackedAt: null,
    flapping: false,
    deliveries: [],
    silenced: false,
    ...over,
  })!;

Deno.test("alerts panel: firing first with Ack and Silence 1 h; resolved folded; delivery warning", async () => {
  const asked: AlertRequest[] = [];
  const screen = await render(
    <AlertsPanel
      now={NOW}
      onAlert={(c) => asked.push(c)}
      alerts={[
        alert({
          id: 2,
          deliveries: [{ channel: "ops-slack", ok: false, at: NOW, error: "HTTP 500" }],
        }),
        alert({
          id: 3,
          rule: "host-down",
          host: "db-1",
          key: "db-1",
          metric: null,
          value: 130,
          silenced: true,
          ackedBy: "fleet-jo",
        }),
        alert({ id: 1, state: "resolved", resolvedAt: NOW - 3600_000 }),
      ]}
    />,
  );
  const html = screen.html();
  assertStringIncludes(html, "2 firing");
  assertStringIncludes(html, "93.2%");
  assertStringIncludes(html, "since 12m");
  assertStringIncludes(html, "not delivered to ops-slack");
  assertStringIncludes(html, "silent 2m");
  assertStringIncludes(html, "1 resolved in the last 24 h");
  assert(html.indexOf("host-down") < html.indexOf("<details"), "firing above the resolved");
  // The acked, silenced alert has neither button; the other has both; the resolved has none.
  assertEquals(buttons(screen.container, "Ack").length, 1);
  assertEquals(buttons(screen.container, "Silence 1 h").length, 1);
  await screen.fireEvent.click(buttons(screen.container, "Ack")[0]);
  await screen.fireEvent.click(buttons(screen.container, "Silence 1 h")[0]);
  assertEquals(asked, [
    { kind: "ack", id: 2, rule: "disk-90", host: "web-1" },
    { kind: "silence", rule: "disk-90", host: "web-1" },
  ]);
  await screen.unmount();

  const quiet = await render(<AlertsPanel now={NOW} alerts={[]} />);
  assertStringIncludes(quiet.html(), "Nothing is firing.");
  assertFalse(quiet.html().includes("<details"));
  await quiet.unmount();
});

Deno.test("machines view: the alerts panel; a machine without CPU or memory shows —", async () => {
  const raw = {
    t: NOW,
    cpu: { pct: null, cores: [], load: null },
    mem: null,
    swap: null,
    disk: [],
    net: null,
    temps: [],
    gpu: null,
  };
  const st = new MachinesState();
  st.apply({
    event: "machines",
    data: JSON.stringify({
      at: NOW,
      machines: [{ id: "web-1", name: "web-1", online: true, lastAt: NOW, latest: raw, pools: [] }],
    }),
  }, NOW);
  st.apply({
    event: "alerts",
    data: JSON.stringify({ at: NOW, alerts: [{ ...alert({}), deliveries: [] }] }),
  }, NOW);
  st.connected = true;
  const screen = await render(
    <MachinesView
      view={st.view(true)}
      now={NOW}
      api={{ history: () => Promise.resolve({ error: "none" }) }}
      routing={null}
      onBack={() => {}}
      onAlert={() => {}}
      message={{ ok: true, text: "disk-90 on web-1: acknowledged." }}
    />,
  );
  const html = screen.html();
  assertStringIncludes(html, "Alerts");
  assertStringIncludes(html, "1 firing");
  assertStringIncludes(html, "disk-90 on web-1: acknowledged.");
  assertStringIncludes(html, "—");
  assertStringIncludes(html, "not reported");
  await screen.unmount();

  // A machines service that sends no alerts: no panel.
  const plain = new MachinesState();
  plain.apply({ event: "machines", data: JSON.stringify({ at: NOW, machines: [] }) }, NOW);
  const none = await render(
    <MachinesView
      view={plain.view(true)}
      now={NOW}
      api={{ history: () => Promise.resolve({ error: "none" }) }}
      routing={null}
      onBack={() => {}}
    />,
  );
  assertFalse(none.html().includes("al-panel"));
  await none.unmount();
});

const TOKEN: JoinToken = {
  token: "fj_" + "a".repeat(43),
  expiresAt: NOW + 3600_000,
  name: "web-2",
  commands: {
    sh: "curl -fsSL https://monitor.example.com/install.sh | sudo sh -s -- --join fj_x",
    powershell:
      "iwr -useb https://monitor.example.com/install.ps1 | iex; Install-FleetAgent -Join fj_x",
    docker: "docker run -d --name fleet-agent ghcr.io/brainwires/fleet-agent:1 --join fj_x",
  },
};

Deno.test("join commands: the three lines with copy buttons and the expiry", async () => {
  const screen = await render(<JoinCommands token={TOKEN} now={NOW} />);
  const html = screen.html();
  for (const c of Object.values(TOKEN.commands)) {
    assertStringIncludes(html, c.replace(/&/g, "&amp;"));
  }
  assertStringIncludes(html, "Linux / macOS");
  assertStringIncludes(html, "Windows (PowerShell, as Administrator)");
  assertStringIncludes(html, "Docker");
  assertStringIncludes(html, "(60 min)");
  assertStringIncludes(html, "for web-2");
  assertEquals(buttons(screen.container, "Copy").length, 3);
  await screen.unmount();
});

Deno.test("add a server: an invalid name is refused; the hub's lines show after the press", async () => {
  const asked: (string | null)[] = [];
  const screen = await render(
    <AddServer
      now={() => NOW}
      join={(name) => {
        asked.push(name);
        return Promise.resolve({ ok: true, token: TOKEN });
      }}
    />,
  );
  const input = walk(screen.container).find((e) => e.localName === "input")!;
  await screen.fireEvent.input(input, { target: { value: "-bad name" } });
  assertEquals(input.getAttribute("aria-invalid"), "true");
  const add = buttons(screen.container, "Add a server")[0];
  assert(add.hasAttribute("disabled"));
  await screen.fireEvent.input(input, { target: { value: " web-2 " } });
  await screen.fireEvent.click(buttons(screen.container, "Add a server")[0]);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(asked, ["web-2"]);
  assertStringIncludes(screen.html(), "install.sh");
  await screen.unmount();

  const failing = await render(
    <AddServer join={() => Promise.resolve({ ok: false, message: "The hub refused." })} />,
  );
  await failing.fireEvent.click(buttons(failing.container, "Add a server")[0]);
  await new Promise((r) => setTimeout(r, 0));
  assertStringIncludes(failing.html(), "The hub refused.");
  await failing.unmount();
});
