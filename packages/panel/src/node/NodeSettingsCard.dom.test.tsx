import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, press, typed, until } from "../test/dom.ts";
import { NodeSettingsCard } from "./NodeSettingsCard.tsx";

const SECRET = "s3cr3t-collector-token";

const SETTINGS: Schemas["NodeSettings"] = {
  logLevel: "info",
  keepSystemBackups: 7,
  nodeName: null,
  hostName: "host-1",
  otlpEndpoint: null,
  hasOtlpHeaders: false,
  gatewayCpuMillis: 2000,
  gatewayMemoryMib: 1024,
  pendingRestart: [],
  restart: { supported: true, unsupportedReason: null },
  revision: 1,
};

const STATUS: Schemas["SystemUpdateStatus"] = {
  version: "1.0.0",
  supported: true,
  unsupportedReason: null,
  inProgress: false,
  needsRecovery: false,
  record: null,
  available: null,
};

/** A node answering the settings routes from `state`, keeping every body it was sent. */
const node = (state: { settings: Schemas["NodeSettings"] }) => {
  const sent: Array<unknown> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") return answerChecks(request, () => true);
    if (path === "/v1/system/update") return json(STATUS);
    if (path === "/v1/system/restart") {
      sent.push("restart");
      return json({ restartId: "r1", containerId: "c1" }, 202);
    }
    if (path === "/v1/system/settings" && request.method === "PATCH") {
      const body = await request.json();
      sent.push(body);
      state.settings = {
        ...state.settings,
        hasOtlpHeaders: true,
        gatewayMemoryMib: 2048,
        pendingRestart: ["otlpHeaders", "gatewayMemoryMib"],
        revision: state.settings.revision + 1,
      };
      return json(state.settings);
    }
    return json(state.settings);
  });
  return sent;
};

const shown = () => document.body.textContent ?? "";

const button = (name: string) => {
  const found = [...document.body.querySelectorAll("button")].find(
    (each) => each.textContent?.trim() === name,
  );
  if (found === undefined) throw new Error(`no button ${name} in: ${shown()}`);
  return found;
};

const input = (label: string) => {
  const found = [...document.body.querySelectorAll("label")].find((each) =>
    each.textContent?.startsWith(label),
  );
  const field = document.getElementById(found?.htmlFor ?? "");
  if (!(field instanceof HTMLInputElement)) throw new Error(`no input ${label} in: ${shown()}`);
  return field;
};

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () =>
    createRoot(host).render(
      <QueryClientProvider client={client}>
        <NodeSettingsCard />
      </QueryClientProvider>,
    ),
  );
};

describe("NodeSettingsCard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("refuses what it cannot save, sends only the changes, and offers the restart they wait for", async () => {
    const state = { settings: SETTINGS };
    const sent = node(state);
    await mount();
    await until(() => expect(shown()).toContain("Applies on restart"));
    expect(button("Save").disabled).toBe(true);

    await typed(input("Gateway memory"), "64");
    expect(shown()).toContain("Memory must be a whole number from 128 to 65536.");
    expect(button("Save").disabled).toBe(true);
    await typed(input("Gateway memory"), "2048");

    await press(button("Add headers"));
    await typed(input("OTLP headers"), SECRET);
    expect(shown()).toContain("Pair 1 is not Key=Value.");
    expect(shown()).not.toContain(SECRET);
    await typed(input("OTLP headers"), `Authorization=Bearer ${SECRET}`);
    await press(button("Save"));
    await until(() => expect(shown()).toContain("Saved, waiting for a restart"));
    expect(sent).toEqual([
      { revision: 1, otlpHeaders: `Authorization=Bearer ${SECRET}`, gatewayMemoryMib: 2048 },
    ]);
    expect(shown()).toContain("OTLP headers and gateway memory");
    expect(shown()).toContain("Headers stored");
    expect(shown()).not.toContain(SECRET);

    await press(button("Restart alloco"));
    await until(() => expect(shown()).toContain("sites drop traffic for a few seconds"));
    await press(button("Restart"));
    await until(() => expect(sent).toContain("restart"));
  });

  it("removes stored headers only once saved, and says why a node cannot restart itself", async () => {
    const reason =
      "This node was not installed with install.sh (no launch.json), so it cannot restart itself.";
    const state = {
      settings: {
        ...SETTINGS,
        hasOtlpHeaders: true,
        pendingRestart: ["otlpHeaders" as const],
        restart: { supported: false, unsupportedReason: reason },
      },
    };
    const sent = node(state);
    await mount();
    await until(() => expect(shown()).toContain("Headers stored"));
    expect(shown()).toContain(reason);
    expect(
      [...document.body.querySelectorAll("button")].some(
        (each) => each.textContent?.trim() === "Restart alloco",
      ),
    ).toBe(false);
    await press(button("Remove"));
    expect(shown()).toContain("Headers will be removed");
    await press(button("Save"));
    await until(() => expect(sent).toEqual([{ revision: 1, otlpHeaders: null }]));
  });
});
