import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { backupsQuery } from "../api/storage.ts";
import { answerChecks, json, press } from "../test/dom.ts";
import { testUnit } from "../test/fixtures.ts";
import { filterBackups } from "./BackupFilter.tsx";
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

const UNIT = testUnit({
  id: "unt_01m83gn9e8ef7bz15dxksj99sv",
  projectId: PROJECT,
  name: "paper",
  config: {
    mounts: [{ volumeId: VOLUME.id, volumeName: VOLUME.name, target: "/data", readOnly: false }],
  },
  createdAt: "2026-12-07T12:00:00.000Z",
});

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

/** A node holding `backups` of the server's one volume, allowing every action `allow` passes. */
const node = (
  backups: ReadonlyArray<Schemas["Backup"]>,
  allow: (check: Schemas["Check"]) => boolean = () => true,
) => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      return answerChecks(request, allow);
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

const mount = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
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
      expect(
        document.body.querySelector("button[aria-label^='Backup actions for world (']"),
      ).not.toBeNull(),
    );
    await press(document.body.querySelector("button[aria-label^='Backup actions for world (']"));
    await until(() => expect(document.body.querySelector("[role=menuitem]")).not.toBeNull());
  };
  return {
    client,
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

  it("only counts completed backups as restore points, and filters by volume id", () => {
    const manual = backupOf("manual", "done", null);
    const safety = {
      ...backupOf("safety", "done", null),
      volume: { id: "another-volume", name: manual.volume.name },
    };
    const failed = backupOf("scheduled", "failed", null);
    const missing = backupOf("manual", "missing", null);
    const upload = backupOf("uploaded", "done", LATER);
    const exported = backupOf("export", "done", LATER);
    const rows = [
      upload,
      failed,
      manual,
      backupOf("manual", "running", null),
      safety,
      missing,
      exported,
    ];
    expect(filterBackups(rows, "Restore points").rows).toEqual([manual, safety]);
    expect(filterBackups(rows, "Problems").rows).toEqual([failed, missing]);
    expect(filterBackups(rows, "Transfers").rows).toEqual([upload, exported]);
    expect(filterBackups(rows, safety.volume.id).rows).toEqual([safety]);
    expect(filterBackups(rows, "All").rows).toEqual(rows);
  });

  it("keeps a filter selected as rows finish or disappear", () => {
    const manual = backupOf("manual", "done", null);
    const other = { id: "another-volume", name: "plugins" };
    const completed = filterBackups([manual], "Manual");
    expect(completed.key).toBe("Manual");
    expect(completed.rows).toEqual([manual]);
    const noProblems = filterBackups([manual], "Problems");
    expect(noProblems.key).toBe("Problems");
    expect(noProblems.rows).toEqual([]);
    const removed = filterBackups([manual], other);
    expect(removed.label).toBe("plugins");
    expect(removed.rows).toEqual([]);
    expect(removed.options.map((option) => option.key)).toEqual(["All", other.id]);
  });

  it("identifies each backup in the menu and hides filters when the last rows disappear", async () => {
    node([
      backupOf("manual", "failed", null),
      { ...backupOf("scheduled", "done", null), id: "another-backup" },
    ]);
    const page = await mount();
    const filter = () => document.querySelector("button[aria-label^='Filter backups']");
    try {
      await until(() => expect(filter()).not.toBeNull());
      // A compact toolbar control, as tall as Back up now beside it and with a 44px touch target.
      expect(filter()?.getAttribute("data-compact-control")).toBe("toolbar");
      const labels = Array.from(
        document.querySelectorAll("button[aria-label^='Backup actions for world']"),
        (button) => button.getAttribute("aria-label"),
      );
      expect(new Set(labels).size).toBe(2);
      await press(filter());
      await until(() => expect(page.item("Problems")).toBeDefined());
      await press(page.item("Problems"));
      await until(() => expect(filter()?.getAttribute("aria-label")).toContain("Problems"));
      await act(async () => {
        page.client.setQueryData(backupsQuery(PROJECT).queryKey, { cursor: "c2", backups: [] });
      });
      await until(() => expect(page.text()).toContain("No backups yet"));
      expect(filter()).toBeNull();
      expect(document.querySelector("button[aria-label='Clear backup filter']")).toBeNull();
    } finally {
      await page.unmount();
    }
  });

  it("totals only the archives still stored, by destination, following the filter", async () => {
    const S3 = {
      kind: "s3",
      integrationId: "int_01m83gn9e8ef7bz15dxksj99sv",
      bucket: "backups",
      region: "eu-west-1",
      prefix: "",
      addressing: "path",
    } as const;
    const KiB = 1024;
    node([
      { ...backupOf("manual", "done", null), id: "a", sizeBytes: 3 * KiB },
      { ...backupOf("scheduled", "done", null), id: "b", sizeBytes: 5 * KiB, destination: S3 },
      // Expired, and still on the disk until the node sweeps it.
      { ...backupOf("uploaded", "done", "2026-12-07T13:00:00.000Z"), id: "c", sizeBytes: KiB },
      { ...backupOf("safety", "deleting", null), id: "d", sizeBytes: 2 * KiB },
      { ...backupOf("manual", "missing", null), id: "e", sizeBytes: 100 * KiB },
      { ...backupOf("manual", "failed", null), id: "f", sizeBytes: null },
      { ...backupOf("scheduled", "running", null), id: "g", sizeBytes: null },
    ]);
    const page = await mount();
    const pick = async (label: string) => {
      await press(document.querySelector("button[aria-label^='Filter backups']"));
      await until(() => expect(page.item(label)).toBeDefined());
      await press(page.item(label));
    };
    try {
      await until(() =>
        expect(page.text()).toContain(
          "11 KiB stored: 6 KiB on this node, 5 KiB on S3, plus 1 archive of unknown size",
        ),
      );
      await pick("Manual");
      await until(() => expect(page.text()).toContain("3 KiB on this node"));
      expect(page.text()).not.toContain("unknown size");
      await pick("Problems");
      await until(() => expect(page.text()).toContain("No archives stored"));
    } finally {
      await page.unmount();
    }
  });

  it("offers Back up now only to whoever may also restart the servers writing to the volume", async () => {
    // A backup stops or pauses each writer, then starts it again.
    node([], (check) => check.action !== "power.restart");
    const page = await mount();
    const button = () =>
      [...document.body.querySelectorAll("button")].find((each) =>
        each.textContent?.includes("Back up now"),
      );
    const reason = () => {
      const described = button()?.getAttribute("aria-describedby");
      return described ? document.getElementById(described)?.textContent : undefined;
    };
    try {
      await until(() => expect(reason()).toBe("Not allowed."));
    } finally {
      await page.unmount();
    }
  });

  it("shows a restored or superseded transfer as expired", async () => {
    node([backupOf("uploaded", "done", "2026-01-01T00:00:00.000Z")]);
    const page = await mount();
    await until(() => expect(page.text()).toContain("Expired"));
    expect(page.text()).not.toContain("Expires");
    expect(page.text()).not.toContain("Ready");
    await page.openActions();
    expect(page.item("Import…")?.getAttribute("aria-description")).toBe("This upload has expired.");
    await page.unmount();
  });

  it("disables download when an export has expired", async () => {
    node([backupOf("export", "done", "2020-01-01T00:00:00.000Z")]);
    const page = await mount();
    await page.openActions();
    expect(page.item("Download archive")?.getAttribute("aria-description")).toBe(
      "This export has expired.",
    );
    expect(page.item("Restore…")).toBeUndefined();
    await page.unmount();
  });

  it("calls out secrets and does not promise a safety copy on a fresh volume", async () => {
    node([{ ...backupOf("manual", "done", null), includesManagedFiles: true }]);
    const page = await mount();
    await page.openActions();
    await press(page.item("Restore…"));
    await until(() => expect(page.dialog()).toContain("Restore world?"));
    expect(page.dialog()).toContain("old secret values");
    expect(page.dialog()).toContain("empty volume");
    expect(page.dialog()).not.toContain("safety backup");
    await page.unmount();
  });

  it("says a backup with managed files needs more than restoring or downloading a plain one", async () => {
    // B14: those files may hold rendered secrets.
    const managed = { ...backupOf("manual", "done", null), includesManagedFiles: true };
    node([managed], (check) => check.action !== "secret.reveal");
    const page = await mount();
    await page.openActions();
    await until(() =>
      expect(page.item("Restore…")?.getAttribute("aria-description")).toBe(
        "This backup holds managed files: restoring it also needs permission to reveal the project's secrets.",
      ),
    );
    expect(page.item("Download archive")?.getAttribute("aria-description")).toBe(
      "This backup holds managed files: downloading it also needs permission to reveal the project's secrets.",
    );
    await page.unmount();

    node([backupOf("manual", "done", null)], (check) => check.action !== "secret.reveal");
    const plain = await mount();
    await plain.openActions();
    await until(() =>
      expect(plain.item("Restore…")?.getAttribute("aria-disabled")).not.toBe("true"),
    );
    expect(plain.item("Restore…")?.hasAttribute("aria-description")).toBe(false);
    await plain.unmount();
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
    expect(page.dialog()).not.toContain("empty volume");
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
