// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// The Settings view's runners API fields (`integrations.runners`): a URL input and a token file
// path, each checked as typed (an http(s) origin without a path; an absolute or ~/ path; both or
// neither), saved into the settings when valid. Rendered with denext/testing; no network.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { render, type TestElement } from "denext/testing";
import { ORG_SETTINGS } from "./fixture-settings.ts";
import { runnersApiErrors, type SettingsApi, SettingsView } from "../app/settings-view.tsx";
import { type FleetSettings, validateSettings } from "../lib/settings.ts";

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
const byId = (root: TestElement, id: string) => walk(root).find((e) => e.getAttribute("id") === id);
const button = (root: TestElement, text: string) =>
  walk(root).find((b) => b.localName === "button" && (b.textContent ?? "").trim() === text);

Deno.test("runners API fields: what's wrong is said per field", () => {
  assertEquals(runnersApiErrors(null), { url: null, tokenFile: null });
  assertEquals(
    runnersApiErrors({ url: "http://127.0.0.1:3800", tokenFile: "~/runners.token" }),
    { url: null, tokenFile: null },
  );
  const bad = runnersApiErrors({ url: "http://127.0.0.1:3800/api", tokenFile: "runners.token" });
  assertStringIncludes(bad.url!, "without a path");
  assertStringIncludes(bad.tokenFile!, "absolute or ~/ path");
  assertEquals(
    runnersApiErrors({ url: "https://runners.example", tokenFile: "" }).tokenFile,
    "Needed with an address.",
  );
  assertEquals(
    runnersApiErrors({ url: "", tokenFile: "/etc/runners.token" }).url,
    "Needed with a token file.",
  );
});

Deno.test("runners API fields: typed URL and path inputs, marked invalid, saved when valid", async () => {
  const saved: FleetSettings[] = [];
  const api: SettingsApi = {
    save: (s) => {
      saved.push(s);
      return Promise.resolve(validateSettings(s));
    },
    tokenInfo: () => Promise.reject(new Error("unused")),
    ownerRepos: () => Promise.resolve([]),
    onOpen: () => {},
  };
  const screen = await render(
    <SettingsView
      settings={ORG_SETTINGS}
      machine={{ dataDir: "/data", spoolDir: null, healthFile: null, os: "darwin" }}
      auth="gh"
      api={api}
      signIn={{
        submit: () => Promise.resolve({ ok: true as const }),
        retryGh: () => Promise.resolve(true),
        usePublic: () => Promise.resolve(),
      }}
      onClose={() => {}}
      onRerun={() => {}}
    />,
  );
  const settle = () => screen.act(() => new Promise<void>((r) => setTimeout(r, 0)));
  await settle();
  assertStringIncludes(screen.html(), "Runners API");
  const url = byId(screen.container, "set-runners-url")!;
  assertEquals(url.getAttribute("type"), "url");
  assertFalse(url.hasAttribute("aria-invalid"));
  await screen.fireEvent.input(url, { target: { value: "http://127.0.0.1:3800/api" } });
  await settle();
  const url2 = byId(screen.container, "set-runners-url")!;
  assertEquals(url2.getAttribute("aria-invalid"), "true");
  assertStringIncludes(byId(screen.container, "set-runners-url-err")!.textContent ?? "", "origin");
  assertStringIncludes(
    byId(screen.container, "set-runners-token-err")!.textContent ?? "",
    "Needed with an address.",
  );
  await screen.fireEvent.input(url2, { target: { value: "http://127.0.0.1:3800" } });
  await screen.fireEvent.input(byId(screen.container, "set-runners-token")!, {
    target: { value: "~/.config/runners/admin.token" },
  });
  await settle();
  assertFalse(byId(screen.container, "set-runners-url")!.hasAttribute("aria-invalid"));
  assertEquals(byId(screen.container, "set-runners-token-err"), undefined);
  await screen.fireEvent.click(button(screen.container, "Save")!);
  await settle();
  assertEquals(saved.length, 1);
  assertEquals(saved[0].integrations.runners, {
    url: "http://127.0.0.1:3800",
    tokenFile: "~/.config/runners/admin.token",
  });
  assertEquals(saved[0].integrations.runnerScheduler, ORG_SETTINGS.integrations.runnerScheduler);
  assert(validateSettings(saved[0]).ok);
  await screen.unmount();
});
