// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// A host's drain in the window: its badges (draining with the reason, the release's first 12
// characters, upgrade pending), Drain host with an optional reason or Resume host while it drains,
// and which scheduler host a Machines card is. Rendered with denext/testing; no network.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { render, type TestElement } from "denext/testing";
import { HostBadges, HostControls, type HostRequest } from "../app/controls.tsx";
import { machineHost } from "../app/machines-view.tsx";
import type { HostState } from "../lib/pool-state.ts";
import type { Machine } from "../lib/machines.ts";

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
const button = (root: TestElement, text: string) =>
  walk(root).find((b) => b.localName === "button" && (b.textContent ?? "").trim() === text);

const A = "0123456789ab".repeat(6).slice(0, 64);
const B = "ba9876543210".repeat(6).slice(0, 64);
const HOST: HostState = {
  id: "linux-box",
  pools: ["linux-amd64"],
  release: A,
  releaseWanted: A,
  draining: null,
};

Deno.test("host badges: draining with its reason, the short release, upgrade pending", async () => {
  const draining = await render(
    <HostBadges
      host={{ ...HOST, draining: { since: 1, reason: "kernel upgrade", actor: "fleet-jo" } }}
    />,
  );
  const html = draining.html();
  assertStringIncludes(html, "draining: kernel upgrade");
  assertStringIncludes(html, "chip-paused");
  assertStringIncludes(html, ">0123456789ab<");
  assertFalse(html.includes("upgrade pending"));
  await draining.unmount();
  const pending = await render(<HostBadges host={{ ...HOST, releaseWanted: B }} />);
  assertStringIncludes(pending.html(), "upgrade pending");
  assertFalse(pending.html().includes("draining"));
  await pending.unmount();
  // Unknown releases: no release chip, no upgrade pending.
  const unknown = await render(<HostBadges host={{ ...HOST, release: null, releaseWanted: B }} />);
  assertFalse(unknown.html().includes("chip-pool"));
  assertFalse(unknown.html().includes("upgrade pending"));
  await unknown.unmount();
});

Deno.test("host controls: Drain host sends the typed reason; Resume host while draining", async () => {
  const asked: HostRequest[] = [];
  const screen = await render(
    <HostControls host="linux-box" draining={false} onHost={(c) => asked.push(c)} />,
  );
  assertEquals(button(screen.container, "Resume host"), undefined);
  await screen.fireEvent.click(button(screen.container, "Drain host")!);
  const input = walk(screen.container).find((e) => e.localName === "input")!;
  assertEquals(input.getAttribute("type"), "text");
  await screen.fireEvent.input(input, { target: { value: "  kernel upgrade " } });
  await screen.fireEvent.click(button(screen.container, "Drain host")!);
  assertEquals(asked, [
    { kind: "drain", host: "linux-box" },
    { kind: "drain", host: "linux-box", reason: "kernel upgrade" },
  ]);
  await screen.unmount();
  const resume = await render(
    <HostControls host="linux-box" draining onHost={(c) => asked.push(c)} />,
  );
  assertEquals(button(resume.container, "Drain host"), undefined);
  await resume.fireEvent.click(button(resume.container, "Resume host")!);
  assertEquals(asked.at(-1), { kind: "resume", host: "linux-box" });
  await resume.unmount();
});

Deno.test("machines: a card is the scheduler host with its id, else the one running its pool", () => {
  const m = (id: string, pools: string[]) =>
    ({ id, pools: pools.map((name) => ({ name })) }) as unknown as Machine;
  const hosts = {
    "linux-box": HOST,
    "mac-box": { ...HOST, id: "mac-box", pools: ["mac-aarch64"] },
  };
  assertEquals(machineHost(m("linux-box", []), hosts)?.id, "linux-box");
  assertEquals(machineHost(m("build-mac", ["mac-aarch64"]), hosts)?.id, "mac-box");
  assertEquals(machineHost(m("laptop", ["win-amd64"]), hosts), null);
  assert(machineHost(m("linux-box", []), undefined) === null);
});
