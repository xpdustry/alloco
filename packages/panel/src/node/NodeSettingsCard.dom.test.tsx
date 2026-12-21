import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, delivered, json, press, typed, until } from "../test/dom.ts";
import { UnsavedPill } from "../ui/UnsavedPill.tsx";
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
  host: { cpuMillis: 8000, memoryMib: 16_384 },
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

interface NodeState {
  settings: Schemas["NodeSettings"];
  /** How a restart ends: the record it leaves, and the settings the node then shows. */
  restarted?: { readonly stage: "done" | "rolled_back"; readonly failure: string | null };
  status?: Schemas["SystemUpdateStatus"];
}

/** A node answering the settings routes from `state`, keeping every body it was sent. */
const node = (state: NodeState) => {
  const sent: Array<unknown> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") return answerChecks(request, () => true);
    if (path === "/v1/readyz") return json({ status: "ready", version: STATUS.version });
    if (path === "/v1/system/update") return json(state.status ?? STATUS);
    if (path === "/v1/system/restart") {
      sent.push("restart");
      const ended = state.restarted;
      if (ended !== undefined) {
        state.status = {
          ...STATUS,
          record: {
            updateId: "r1",
            kind: "restart",
            stage: ended.stage,
            targetVersion: STATUS.version,
            failure: ended.failure,
            updatedAt: "2026-12-16T12:01:00.000Z",
          },
        };
        // The node took its settings on, or came back as it was.
        if (ended.stage === "done") state.settings = { ...state.settings, pendingRestart: [] };
      }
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

/** Opens the restart's confirmation: the button acts once the node said its version and the gate opened. */
const confirmRestart = async () => {
  for (let tries = 0; tries < 50 && !shown().includes("Restart alloco?"); tries++) {
    await until(() => expect(button("Restart alloco").disabled).toBe(false));
    await press(button("Restart alloco"));
    await delivered();
  }
  expect(shown()).toContain("Restart alloco?");
};

const hasButton = (name: string) =>
  [...document.body.querySelectorAll("button")].some((each) => each.textContent?.trim() === name);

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

const named = (label: string) => {
  const field = document.querySelector(`[aria-label="${label}"]`);
  if (!(field instanceof HTMLInputElement)) throw new Error(`no input ${label} in: ${shown()}`);
  return field;
};

let root: Root | null = null;

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const client = createQueryClient({ retryDelay: 0 });
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <NodeSettingsCard />
        <UnsavedPill />
      </QueryClientProvider>,
    ),
  );
};

describe("NodeSettingsCard", () => {
  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("refuses what it cannot save, sends only the changes, and offers the restart they wait for", async () => {
    const state: NodeState = { settings: SETTINGS };
    const sent = node(state);
    await mount();
    await until(() => expect(shown()).toContain("Applies on restart"));
    expect(hasButton("Save")).toBe(false);

    expect(shown()).toContain("This host has 8 cores.");
    expect(shown()).toContain("This host has 16 GiB.");
    await typed(input("Gateway memory"), "0.0625");
    expect(shown()).toContain("Memory must be from 0.125 to 64 GiB.");
    expect(button("Save").disabled).toBe(true);
    await typed(input("Gateway memory"), "2");

    await press(button("Add headers"));
    await typed(named("Header 1, value"), `Bearer ${SECRET}`);
    expect(named("Header 1, value").type).toBe("password");
    expect(shown()).toContain("Enter this header's name.");
    expect(shown()).not.toContain(SECRET);
    await typed(named("Header 1, name"), "Authorization");
    await press(button("Save"));
    await until(() => expect(shown()).toContain("Saved, waiting for a restart"));
    await until(() => expect(button("Restart alloco").disabled).toBe(false));
    expect(sent).toEqual([
      { revision: 1, otlpHeaders: `Authorization=Bearer ${SECRET}`, gatewayMemoryMib: 2048 },
    ]);
    expect(shown()).toContain("OTLP headers and gateway memory");
    expect(shown()).toContain("Headers stored");
    expect(shown()).not.toContain(SECRET);

    await confirmRestart();
    await until(() => expect(shown()).toContain("sites drop traffic for a few seconds"));
    await press(button("Restart"));
    await until(() => expect(sent).toContain("restart"));
  });

  it("hides a header's value again when a paste replaces it, and what a keyboard inserts", async () => {
    node({ settings: SETTINGS });
    await mount();
    await until(() => expect(hasButton("Add headers")).toBe(true));
    await press(button("Add headers"));
    await typed(named("Header 1, value"), "Bearer old");
    await press(document.querySelector('[aria-label="Show the value of header 1"]'));
    expect(named("Header 1, value").type).toBe("text");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: { getData: () => `Authorization: Bearer ${SECRET}` },
    });
    await act(async () => named("Header 1, name").dispatchEvent(paste));
    expect(named("Header 1, name").value).toBe("Authorization");
    expect(named("Header 1, value").value).toBe(`Bearer ${SECRET}`);
    expect(named("Header 1, value").type).toBe("password");

    await press(button("Add header"));
    await typed(named("Header 2, name"), `Bearer ${SECRET}`);
    expect(named("Header 2, name").value).toBe("");
    expect(named("Header 2, value").value).toBe(`Bearer ${SECRET}`);
    expect(named("Header 2, value").type).toBe("password");
  });

  it("goes on to the value at a separator typed after a name", async () => {
    node({ settings: SETTINGS });
    await mount();
    await until(() => expect(hasButton("Add headers")).toBe(true));
    await press(button("Add headers"));
    await typed(named("Header 1, name"), "Authorization");
    await typed(named("Header 1, name"), "Authorization:");
    expect(named("Header 1, name").value).toBe("Authorization");
    expect(document.activeElement).toBe(named("Header 1, value"));

    // Pasted with its separator too: the token pasted next must not land in the name.
    await press(button("Add header"));
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, { clipboardData: { getData: () => "X-Token: " } });
    await act(async () => named("Header 2, name").dispatchEvent(paste));
    expect(named("Header 2, name").value).toBe("X-Token");
    expect(document.activeElement).toBe(named("Header 2, value"));
  });

  it("offers a small host's gateway no more than it has, keeping a larger limit saved", async () => {
    const small = {
      ...SETTINGS,
      gatewayCpuMillis: 2000,
      gatewayMemoryMib: 1024,
      host: { cpuMillis: 1000, memoryMib: 512 },
    };
    const sent = node({ settings: small });
    await mount();
    await until(() => expect(shown()).toContain("Applies on restart"));
    expect(document.body.querySelectorAll("[data-slot=resource-tick]")).toHaveLength(6);
    expect(shown()).toContain("This host has 1 core, less than the gateway may use.");
    expect(shown()).toContain("This host has 512 MiB, less than the gateway may use.");
    expect(input("Gateway CPU").value).toBe("2");
    expect(input("Gateway memory").value).toBe("1");

    await typed(input("Node name"), "eu-1");
    await press(button("Save"));
    await until(() => expect(sent).toHaveLength(1));
    expect(sent).toEqual([{ revision: 1, nodeName: "eu-1" }]);
  });

  it("says a restart applied the settings, and only that, once it did", async () => {
    const state: NodeState = {
      settings: { ...SETTINGS, pendingRestart: ["otlpEndpoint"] },
      restarted: { stage: "done", failure: null },
    };
    node(state);
    await mount();
    await confirmRestart();
    // Only the exporter changes: the gateway keeps serving.
    await until(() => expect(shown()).toContain("The gateway keeps serving sites."));
    expect(shown()).not.toContain("drop traffic");
    await press(button("Restart"));
    await until(() => expect(shown()).toContain("alloco restarted with its new settings."));
    await until(() => expect(shown()).not.toContain("Waiting for restart"));
    expect(hasButton("Restart alloco")).toBe(false);

    // A later save makes that old news, and offers the restart the new change waits for.
    await typed(input("Gateway memory"), "2");
    await press(button("Save"));
    await until(() => expect(shown()).toContain("Saved, waiting for a restart"));
    expect(shown()).not.toContain("alloco restarted with its new settings.");
    expect(hasButton("Restart alloco")).toBe(true);
  });

  it("keeps the restart on offer after a rollback, beside why", async () => {
    const failure = "check: The restarted node failed to start: its gateway never ran";
    const state: NodeState = {
      settings: { ...SETTINGS, gatewayMemoryMib: 128, pendingRestart: ["gatewayMemoryMib"] },
      restarted: { stage: "rolled_back", failure },
    };
    node(state);
    await mount();
    await confirmRestart();
    await press(button("Restart"));
    await until(() => expect(shown()).toContain("The restarted node did not stay ready"));
    expect(shown()).toContain(failure);
    expect(shown()).toContain("Saved, waiting for a restart");
    expect(shown()).toContain("gateway memory.");
    expect(hasButton("Restart alloco")).toBe(true);
  });

  it("removes stored headers only once saved, and says why a node cannot restart itself", async () => {
    const reason =
      "This node was not installed with install.sh (no launch.json), so it cannot restart itself.";
    const state: NodeState = {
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
    expect(hasButton("Restart alloco")).toBe(false);
    await press(button("Remove"));
    expect(shown()).toContain("Headers will be removed");
    await press(button("Save"));
    await until(() => expect(sent).toEqual([{ revision: 1, otlpHeaders: null }]));
  });
});
