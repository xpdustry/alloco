import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json } from "../test/dom.ts";
import { Announcer } from "../ui/Announcer.tsx";
import { Toaster } from "../ui/Toaster.tsx";
import { useVolumeTransfers } from "./VolumeTransfers.tsx";

const VOLUME: Schemas["Volume"] = {
  id: "vol_01m83gn9e8ef7bz15dxksj99sv",
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  name: "world",
  capBytes: 64 * 1024 * 1024,
  ownerUid: 1000,
  ownerGid: 1000,
  shareGroupGid: null,
  backupPolicyId: null,
  includeManagedFiles: false,
  allocation: null,
  mounters: [],
  revision: 1,
  createdAt: "2026-12-07T12:00:00.000Z",
};

/** The volume once a server used it, so it holds something to export. */
const USED: Schemas["Volume"] = {
  ...VOLUME,
  allocation: { id: "val_01m83gn9e8ef7bz15dxksj99sv", quota: "hard", createdAt: VOLUME.createdAt },
};

/** Far ahead, so kept transfers have not expired yet. */
const LATER = "2099-01-01T00:00:00.000Z";

/** The volume mounted on a server, whose Backups tab lists its transfers. */
const MOUNTED: Schemas["Volume"] = {
  ...VOLUME,
  mounters: [
    {
      unitId: "unt_01m83gn9e8ef7bz15dxksj99sv",
      unitName: "paper",
      target: "/data",
      readOnly: false,
    },
  ],
};

const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";

const UPLOADED: Schemas["Backup"] = {
  id: BACKUP,
  projectId: VOLUME.projectId,
  policyId: null,
  kind: "uploaded",
  volume: { id: VOLUME.id, name: VOLUME.name },
  destination: { kind: "local" },
  state: "done",
  sizeBytes: 1000,
  sha256: null,
  includesManagedFiles: false,
  format: "tar",
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: "2026-12-07T12:01:00.000Z",
  expiresAt: LATER,
};

const problem = (status: number, title: string) =>
  new Response(JSON.stringify({ type: "about:blank", title, status, detail: title }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });

const exportOf = (state: Schemas["BackupState"]): Schemas["Backup"] => ({
  id: BACKUP,
  projectId: VOLUME.projectId,
  policyId: null,
  kind: "export",
  volume: { id: VOLUME.id, name: VOLUME.name },
  destination: { kind: "local" },
  state,
  sizeBytes: state === "done" ? 4096 : null,
  sha256: null,
  includesManagedFiles: false,
  format: "tar.zst",
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: state === "running" ? null : "2026-12-07T12:01:00.000Z",
  expiresAt: LATER,
});

const operationOf = (kind: string, state: Schemas["OperationState"]): Schemas["Operation"] => ({
  id: OPERATION,
  kind,
  actor: "system",
  state,
  scope: `project:${VOLUME.projectId}`,
  error: null,
  problem: null,
  steps: [],
  outputCursor: null,
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: state === "running" ? null : "2026-12-07T12:01:00.000Z",
});

interface Node {
  /** The project's backups, among them the export alloco keeps for the volume. */
  readonly backups?: ReadonlyArray<Schemas["Backup"]>;
  readonly operation?: Schemas["Operation"];
  /** How `POST /backups?kind=export` answers; the default starts {@link OPERATION}. */
  readonly started?: () => Response;
  /** Holds operation reads until resolved, to see the gap before the first one lands. */
  readonly operationRead?: Promise<void>;
  /** How `POST /backups/:id/restore` answers; the default starts {@link OPERATION}. */
  readonly restored?: () => Response | Promise<Response>;
}

/** Answers what the dialogs read; `asked` names each path read. */
const node = (answers: Node) => {
  const asked: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/v1/checks") {
      return answerChecks(request, () => true);
    }
    if (path.endsWith("/restore") && request.method === "POST") {
      return answers.restored?.() ?? json({ operationId: OPERATION });
    }
    if (path.endsWith("/backups") && request.method === "POST") {
      return answers.started?.() ?? json({ operationId: OPERATION, backupId: BACKUP });
    }
    if (path.endsWith("/backups")) return json({ cursor: "c1", backups: answers.backups ?? [] });
    if (path.endsWith("/log")) return json({ cursor: "c1", entries: [], outputCursor: null });
    if (path.startsWith("/v1/operations/")) {
      await answers.operationRead;
      return json({ cursor: "c1", operation: answers.operation ?? operationOf("x", "running") });
    }
    return json({});
  });
  return asked;
};

/** An upload the test drives: how much went out, whether it all did, and how it ends. */
class Upload {
  static last: Upload | undefined;
  readonly upload = new EventTarget();
  readonly listeners = new EventTarget();
  aborted = false;
  status = 0;
  response: unknown = null;
  responseType = "";
  constructor() {
    Upload.last = this;
  }
  open() {}
  setRequestHeader() {}
  getResponseHeader() {
    return null;
  }
  addEventListener(type: string, listener: EventListener) {
    this.listeners.addEventListener(type, listener);
  }
  send() {}
  abort() {
    this.aborted = true;
  }
  progress(loaded: number) {
    this.upload.dispatchEvent(Object.assign(new Event("progress"), { loaded }));
  }
  sent() {
    this.upload.dispatchEvent(new Event("load"));
  }
  dropped() {
    this.listeners.dispatchEvent(new Event("error"));
  }
  answered(status: number, response: unknown) {
    this.status = status;
    this.response = response;
    this.listeners.dispatchEvent(new Event("load"));
  }
}

function Harness({ volume }: { readonly volume: Schemas["Volume"] }) {
  const transfers = useVolumeTransfers(volume);
  return (
    <>
      <Announcer />
      <Toaster />
      {transfers.entries.map((entry) => (
        <button key={entry.key} type="button" disabled={entry.disabled} onClick={entry.onSelect}>
          {entry.label}
        </button>
      ))}
      {transfers.dialog}
    </>
  );
}

const link = (name: string) =>
  [...document.body.querySelectorAll("a")].find((each) => each.textContent?.trim() === name);

/** What the shell's live region has read out. */
const announced = () =>
  [...document.body.querySelectorAll('[aria-live="polite"] p')].map((each) => each.textContent);

/** Waits for `seen` to hold, letting React apply each answer (and timer) as it comes. */
const until = (seen: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => undefined);
      seen();
    },
    { timeout: 4_000 },
  );

const mount = async (volume: Schemas["Volume"] = VOLUME) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <Harness volume={volume} />
      </QueryClientProvider>,
    );
  });
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);
  const text = () => document.body.textContent ?? "";
  return {
    button,
    text,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
      document.body.replaceChildren();
    },
  };
};

/** Opens the import dialog, picks an archive, and starts sending it. */
/** Opens the import dialog and picks `archive`. */
const pickArchive = async (
  page: Awaited<ReturnType<typeof mount>>,
  archive = new File([new Uint8Array(1000)], "world.tar"),
) => {
  await until(() => expect(page.button("Import archive…")?.disabled).toBe(false));
  await act(async () => page.button("Import archive…")?.click());
  const picker = document.body.querySelector<HTMLInputElement>('input[type="file"]');
  await act(async () => {
    if (picker === null) return;
    Object.defineProperty(picker, "files", { value: [archive], configurable: true });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

const startImport = async (page: Awaited<ReturnType<typeof mount>>) => {
  vi.stubGlobal("XMLHttpRequest", Upload);
  await pickArchive(page);
  await act(async () => page.button("Replace and import")?.click());
  const upload = Upload.last;
  if (upload === undefined) throw new Error("no upload started");
  return upload;
};

describe("volume transfers", () => {
  // Background notifications follow accepted operations even after unmount.
  // Stop polling the fake node before another test installs its fetch handler.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Upload.last = undefined;
  });

  it("offers a kept export's download again after the menu remounts", async () => {
    node({ backups: [exportOf("done")] });
    const page = await mount(USED);
    await until(() => expect(page.button("Download export…")).toBeDefined());
    await act(async () => page.button("Download export…")?.click());
    await until(() => expect(page.text()).toContain("Exported world"));
    expect(page.text()).toContain("Expires");
    const download = link("Download archive");
    expect(download?.getAttribute("href")).toBe(`/v1/backups/${BACKUP}/archive`);
    expect(download?.hasAttribute("download")).toBe(true);
    expect(page.button("Export again")).toBeDefined();
    await page.unmount();
  });

  it("keeps offering an earlier export's download past a newer failed one", async () => {
    node({
      backups: [
        { ...exportOf("done"), id: "bak_01m83gn9e8ef7bz15dxksj99sa" },
        { ...exportOf("failed"), id: "bak_01m83gn9e8ef7bz15dxksj99sz" },
      ],
    });
    const page = await mount(USED);
    await until(() => expect(page.button("Download export…")).toBeDefined());
    await act(async () => page.button("Download export…")?.click());
    await until(() => expect(page.text()).toContain("Exported world"));
    await page.unmount();
  });

  it("offers the export made last and follows a new one, whatever their IDs", async () => {
    // Short IDs from a scrambled counter: the newer export's ID sorts first.
    const newer = "bak_0k7m4t";
    node({
      backups: [
        { ...exportOf("done"), id: newer, createdAt: "2026-12-07T13:00:00.000Z" },
        { ...exportOf("done"), id: "bak_zt9k7m" },
      ],
    });
    const page = await mount(USED);
    await until(() => expect(page.button("Download export…")).toBeDefined());
    await act(async () => page.button("Download export…")?.click());
    await until(() => expect(link("Download archive")).toBeDefined());
    expect(link("Download archive")?.getAttribute("href")).toBe(`/v1/backups/${newer}/archive`);
    await act(async () => page.button("Export again")?.click());
    await until(() => expect(page.text()).toContain("Exporting world…"));
    await page.unmount();
  });

  it("starts a new export past a failed or expired one", async () => {
    const asked = node({
      backups: [
        {
          ...exportOf("done"),
          id: "bak_01m83gn9e8ef7bz15dxksj99sa",
          expiresAt: "2026-01-01T00:00:00.000Z",
        },
        { ...exportOf("failed"), id: "bak_01m83gn9e8ef7bz15dxksj99sz" },
      ],
    });
    const page = await mount(USED);
    await until(() => expect(page.button("Export archive")?.disabled).toBe(false));
    await act(async () => page.button("Export archive")?.click());
    await until(() => expect(page.text()).toContain("Exporting world…"));
    expect(asked.filter((path) => path === `/v1/volumes/${VOLUME.id}/backups`)).toHaveLength(1);
    await page.unmount();
  });

  it("lets a finished export go once its archive expired, mounted all along", async () => {
    node({
      operation: operationOf("volume.backup", "done"),
      backups: [{ ...exportOf("done"), expiresAt: "2026-01-01T00:00:00.000Z" }],
    });
    const page = await mount(USED);
    await until(() => expect(page.button("Export archive")?.disabled).toBe(false));
    await act(async () => page.button("Export archive")?.click());
    await until(() => expect(page.button("Export archive")).toBeDefined());
    expect(page.button("Exporting…")).toBeUndefined();
    expect(page.text()).not.toContain("Exporting world…");
    await page.unmount();
  });

  it("offers no export of a volume no server has used", async () => {
    node({});
    const page = await mount();
    await until(() => expect(page.button("Export archive")?.disabled).toBe(true));
    await page.unmount();
  });

  it("offers no import into a fresh volume nobody owns", async () => {
    node({});
    const page = await mount({ ...VOLUME, ownerUid: null, ownerGid: null });
    await until(() => expect(page.button("Import archive…")?.disabled).toBe(true));
    await page.unmount();
  });

  it("offers an import into a used volume nobody owns", async () => {
    node({});
    const page = await mount({ ...USED, ownerUid: null, ownerGid: null });
    await until(() => expect(page.button("Import archive…")?.disabled).toBe(false));
    await page.unmount();
  });

  it("follows an export while its archive is not stored yet", async () => {
    node({ operation: operationOf("volume.backup", "running") });
    const page = await mount(USED);
    await until(() => expect(page.button("Export archive")?.disabled).toBe(false));
    await act(async () => page.button("Export archive")?.click());
    await until(() => expect(page.text()).toContain("Exporting world…"));
    expect(link("Download archive")).toBeUndefined();
    await until(() => expect(page.text()).toContain("Preparing export of world…"));
    await page.unmount();
  });

  it("drops the running copy and download from an export alloco refused", async () => {
    node({
      started: () => problem(409, "Volume busy"),
    });
    const page = await mount(USED);
    await until(() => expect(page.button("Export archive")?.disabled).toBe(false));
    await act(async () => page.button("Export archive")?.click());
    await until(() => expect(page.text()).toContain("Export of world did not finish"));
    expect(page.text()).not.toContain("the export keeps running");
    expect(link("Download archive")).toBeUndefined();
    expect(page.text()).not.toContain("Preparing export of world…");
    await page.unmount();
  });

  it("drops the running copy and download from an export whose operation failed", async () => {
    node({ operation: operationOf("volume.backup", "failed") });
    const page = await mount(USED);
    await until(() => expect(page.button("Export archive")?.disabled).toBe(false));
    await act(async () => page.button("Export archive")?.click());
    await until(() => expect(page.text()).toContain("Export of world did not finish"));
    expect(page.text()).not.toContain("the export keeps running");
    expect(link("Download archive")).toBeUndefined();
    await page.unmount();
  });

  it("keeps following an export closed before its operation was first read", async () => {
    let release = () => {};
    node({ operationRead: new Promise((resolve) => (release = resolve)) });
    const page = await mount(USED);
    await until(() => expect(page.button("Export archive")?.disabled).toBe(false));
    await act(async () => page.button("Export archive")?.click());
    await until(() => expect(page.button("Close")).toBeDefined());
    await act(async () => page.button("Close")?.click());
    expect(page.button("Exporting…")).toBeDefined();
    release();
    await until(() => expect(page.button("Exporting…")).toBeDefined());
    await page.unmount();
  });

  it("refuses an empty archive before sending it", async () => {
    node({});
    const page = await mount();
    await pickArchive(page, new File([], "empty.tar"));
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("empty.tar is empty.");
    expect(page.button("Replace and import")?.disabled).toBe(true);
    await page.unmount();
  });

  it("moves focus to the archive chooser once the archive is cleared", async () => {
    node({});
    const page = await mount();
    await pickArchive(page);
    await act(async () =>
      document.body.querySelector<HTMLButtonElement>('[aria-label="Clear archive"]')?.click(),
    );
    expect(document.activeElement?.textContent).toBe("Choose archive…");
    await page.unmount();
  });

  it("announces an import as its upload is stored, restored and finished", async () => {
    node({ operation: operationOf("volume.restore", "done") });
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(page.text()).toContain("Imported into world"));
    await until(() =>
      expect(announced()).toEqual(
        expect.arrayContaining([
          "Upload stored. Starting the import",
          "Importing into world",
          "Imported into world",
        ]),
      ),
    );
    await page.unmount();
  });

  it("announces an import whose restore was refused", async () => {
    node({ restored: () => problem(409, "Volume busy") });
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(announced()).toContain("Import into world did not start"));
    await page.unmount();
  });

  it("lets cancel stop an upload only until the whole archive is sent", async () => {
    node({});
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.progress(500));
    expect(page.button("Cancel upload")?.disabled).toBe(false);
    await act(async () => upload.sent());
    expect(page.button("Cancel upload")?.disabled).toBe(true);
    expect(page.text()).toContain("it can no longer be cancelled");
    await page.unmount();
  });

  it("goes back to the form once an upload is cancelled", async () => {
    node({});
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.progress(200));
    await act(async () => page.button("Cancel upload")?.click());
    expect(upload.aborted).toBe(true);
    await until(() => expect(page.button("Replace and import")?.disabled).toBe(false));
    expect(page.text()).toContain("Import into world?");
    await page.unmount();
  });

  it("points an upload whose connection dropped to the backups it may be listed under", async () => {
    node({});
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.sent());
    await act(async () => upload.dropped());
    await until(() => expect(page.text()).toContain("The connection dropped."));
    expect(page.text()).toContain("alloco keeps it 24 hours: import it with alloco backup restore");
    expect(page.button("Close")).toBeDefined();
    await page.unmount();
  });

  it("reloads backups and operations once an upload's answer is lost, and again on close", async () => {
    const asked = node({});
    const page = await mount();
    const upload = await startImport(page);
    const reads = () => asked.filter((path) => path.endsWith("/backups")).length;
    const before = reads();
    await act(async () => upload.dropped());
    await until(() => expect(reads()).toBe(before + 1));
    await act(async () => page.button("Close")?.click());
    await until(() => expect(reads()).toBe(before + 2));
    await page.unmount();
  });

  it("names the server whose Backups list a mounted volume's lost upload", async () => {
    node({});
    const page = await mount(MOUNTED);
    const upload = await startImport(page);
    await act(async () => upload.dropped());
    await until(() => expect(page.text()).toContain("it is under paper's Backups as Uploaded"));
    await page.unmount();
  });

  it("names the server whose Backups keep a mounted volume's refused upload", async () => {
    node({ restored: () => problem(409, "Volume busy") });
    const page = await mount(MOUNTED);
    const upload = await startImport(page);
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(page.text()).toContain("Import into world did not start"));
    expect(page.text()).toContain("The archive stays under paper's Backups as Uploaded (expires");
    await page.unmount();
  });

  it("restores from an upload as soon as it is stored", async () => {
    const asked = node({ operation: operationOf("volume.restore", "running") });
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.sent());
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(page.text()).toContain("Importing into world…"));
    expect(asked).toContain(`/v1/backups/${BACKUP}/restore`);
    await page.unmount();
  });

  it("leads with a refused import's problem, above the archive picker", async () => {
    node({ restored: () => problem(409, "Volume busy") });
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(page.text()).toContain("Import into world did not start"));
    const dialog = page.text().slice(page.text().indexOf("Import into world did not start"));
    expect(dialog.indexOf("Volume busy")).toBeLessThan(dialog.indexOf("Change archive…"));
    await page.unmount();
  });

  it("shows a neutral Starting while the first restore request is in flight", async () => {
    let answer = (_response: Response) => {};
    node({ restored: () => new Promise<Response>((resolve) => (answer = resolve)) });
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(page.button("Starting…")?.disabled).toBe(true));
    expect(page.button("Try again")).toBeUndefined();
    answer(problem(409, "Volume busy"));
    await until(() => expect(page.button("Try again")).toBeDefined());
    expect(page.button("Starting…")).toBeUndefined();
    await page.unmount();
  });

  it("keeps an upload whose restore was refused, to try again", async () => {
    let refuse = true;
    node({
      operation: operationOf("volume.restore", "running"),
      restored: () => (refuse ? problem(409, "Volume busy") : json({ operationId: OPERATION })),
    });
    const page = await mount();
    const upload = await startImport(page);
    await act(async () => upload.answered(201, UPLOADED));
    await until(() => expect(page.text()).toContain("Import into world did not start"));
    expect(page.text()).toContain("alloco keeps the archive (expires");
    expect(page.text()).toContain(`alloco backup restore ${BACKUP} or once a server mounts world.`);
    expect(page.button("Replace and import")).toBeUndefined();
    refuse = false;
    await act(async () => page.button("Try again")?.click());
    await until(() => expect(page.text()).toContain("Importing into world…"));
    await page.unmount();
  });
});
