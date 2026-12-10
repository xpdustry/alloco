import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { ServerBackups } from "./ServerBackups.tsx";

const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";

const VOLUME: Schemas["Volume"] = {
  id: "vol_01m83gn9e8ef7bz15dxksj99sv",
  projectId: PROJECT,
  name: "world",
  capBytes: 64 * 1024 * 1024,
  ownerUid: 1000,
  ownerGid: 1000,
  shareGroupGid: null,
  backupPolicyId: null,
  includeManagedFiles: false,
  allocation: null,
  mounters: [
    {
      unitId: "unt_01m83gn9e8ef7bz15dxksj99sv",
      unitName: "paper",
      target: "/data",
      readOnly: false,
    },
  ],
  revision: 1,
  createdAt: "2026-12-07T12:00:00.000Z",
};

const UNIT: Schemas["Unit"] = {
  id: "unt_01m83gn9e8ef7bz15dxksj99sv",
  projectId: PROJECT,
  name: "paper",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    runId: null,
    observedAt: null,
    startedAt: null,
    ready: false,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [{ volumeId: VOLUME.id, volumeName: VOLUME.name, target: "/data", readOnly: false }],
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
  },
  startsAfter: [],
  revision: 1,
  createdAt: "2026-12-07T12:00:00.000Z",
};

const backupOf = (
  kind: Schemas["BackupKind"],
  state: Schemas["BackupState"],
  expiresAt: string | null,
): Schemas["Backup"] => ({
  id: "bak_01m83gn9e8ef7bz15dxksj99sv",
  projectId: PROJECT,
  policyId: null,
  kind,
  volume: { id: VOLUME.id, name: VOLUME.name },
  destination: { kind: "local" },
  state,
  sizeBytes: 1000,
  sha256: null,
  includesManagedFiles: false,
  format: "tar",
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: state === "running" ? null : "2026-12-07T12:01:00.000Z",
  expiresAt,
});

/** Far ahead, so a transfer has not expired yet. */
const LATER = "2099-01-01T00:00:00.000Z";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const ALLOW: Schemas["CapabilityDecision"] = {
  status: "allow",
  reason: null,
  missing: [],
  extendUrl: null,
};

const operation: Schemas["Operation"] = {
  id: OPERATION,
  kind: "volume.restore",
  actor: "system",
  state: "running",
  scope: `project:${PROJECT}`,
  error: null,
  problem: null,
  steps: [],
  outputCursor: null,
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: null,
};

/** A node holding `backups` of the server's one volume. */
const node = (backups: ReadonlyArray<Schemas["Backup"]>) => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const body: { readonly checks: ReadonlyArray<Schemas["Check"]> } = await request.json();
      return json({ cursor: "c1", decisions: body.checks.map(() => ALLOW) });
    }
    if (path.endsWith("/restore")) return json({ operationId: OPERATION });
    if (path.endsWith("/backups")) return json({ cursor: "c1", backups });
    if (path.endsWith("/volumes")) return json({ cursor: "c1", volumes: [VOLUME] });
    if (path.endsWith("/log")) return json({ cursor: "c1", entries: [], outputCursor: null });
    if (path.startsWith("/v1/operations/")) return json({ cursor: "c1", operation });
    return json({});
  });
};

const until = (seen: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => undefined);
      seen();
    },
    { timeout: 4_000 },
  );

const press = (target: Element | null | undefined) =>
  act(async () => {
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <ServerBackups org="org_01m83gn9e8ef7bz15dxksj99sv" unit={UNIT} />
      </QueryClientProvider>,
    );
  });
  const text = () => document.body.textContent ?? "";
  const dialog = () => document.body.querySelector("[role=dialog]")?.textContent ?? "";
  const item = (label: string) =>
    [...document.body.querySelectorAll("[role=menuitem]")].find((each) =>
      each.textContent?.includes(label),
    );
  const openActions = async () => {
    await until(() =>
      expect(document.body.querySelector("button[aria-label='Backup actions']")).not.toBeNull(),
    );
    await press(document.body.querySelector("button[aria-label='Backup actions']"));
    await until(() => expect(document.body.querySelector("[role=menuitem]")).not.toBeNull());
  };
  return {
    text,
    dialog,
    item,
    openActions,
    unmount: async () => {
      await act(async () => root.unmount());
      document.body.replaceChildren();
    },
  };
};

describe("server backups", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows a restored or superseded transfer as expired", async () => {
    node([backupOf("uploaded", "done", "2026-01-01T00:00:00.000Z")]);
    const page = await mount();
    await until(() => expect(page.text()).toContain("Expired"));
    expect(page.text()).not.toContain("Expires");
    await page.unmount();
  });

  it("shows when a kept transfer expires", async () => {
    node([backupOf("export", "done", LATER)]);
    const page = await mount();
    await until(() => expect(page.text()).toContain("Expires 1 Jan 2099"));
    expect(page.text()).not.toContain("Expired");
    await page.unmount();
  });

  it("says an arriving upload is still arriving", async () => {
    node([backupOf("uploaded", "running", LATER)]);
    const page = await mount();
    await page.openActions();
    expect(page.item("Import…")?.getAttribute("aria-description")).toBe(
      "The upload is still arriving.",
    );
    expect(page.item("Delete…")?.getAttribute("aria-description")).toBe(
      "The upload is still arriving.",
    );
    await page.unmount();
  });

  it("calls importing an upload an import, and drops what it will do once started", async () => {
    node([backupOf("uploaded", "done", LATER)]);
    const page = await mount();
    await page.openActions();
    await press(page.item("Import…"));
    await until(() => expect(page.dialog()).toContain("Import into world?"));
    expect(page.dialog()).toContain("paper will stop during the import");
    expect(page.dialog()).toContain("Restart paper after importing");
    const confirm = [...document.body.querySelectorAll("[role=dialog] button")].find(
      (each) => each.textContent === "Import",
    );
    await press(confirm);
    await until(() => expect(page.dialog()).toContain("Importing into world…"));
    expect(page.dialog()).not.toContain("A safety backup is taken first");
    await page.unmount();
  });

  it("asks to delete an upload or an export by name", async () => {
    node([backupOf("export", "done", LATER)]);
    const page = await mount();
    await page.openActions();
    await press(page.item("Delete…"));
    await until(() => expect(page.text()).toContain("Delete this export?"));
    expect(page.text()).toContain("The export from");
    await page.unmount();
  });
});
