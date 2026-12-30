import { expect, type Page } from "@playwright/test";

import { patchJson, test, type WorkerNode } from "./harness.ts";
import type { Schemas } from "./wire.ts";

test.use({ reducedMotion: "reduce" });

type Volume = Schemas["VolumeList"]["volumes"][number];
type Half = NonNullable<Volume["incomplete"]>;

const FIRST = "op_3rjwbb";
const SECOND = "op_4rjwbb";
const MOVED = "The volume changed meanwhile";

/** The fake node finishes every restore, so the page is told that one stopped halfway. */
const stopHalfway = async (page: Page, volumeId: string, half: () => Half | null) => {
  await patchJson<Schemas["VolumeList"]>(page, "**/api/projects/*/volumes", ({ volumes }) => {
    const incomplete = half();
    if (incomplete === null) return;
    for (const volume of volumes) if (volume.id === volumeId) volume.incomplete = incomplete;
  });
  await page.route(/\/api\/operations\/op_[34]rjwbb$/u, (route) =>
    route.fulfill({
      json: {
        cursor: "staged:1",
        operation: {
          id: new URL(route.request().url()).pathname.split("/").at(-1),
          kind: "volume.restore",
          actor: "system",
          state: "cancelled",
          scope: "node",
          error: null,
          problem: null,
          steps: [],
          outputCursor: null,
          createdAt: "2026-12-01T12:00:00.000Z",
          finishedAt: "2026-12-01T12:01:00.000Z",
        },
      },
    }),
  );
};

/**
 * One real change on the node, which tells the open page, and the way back. Changing it back at once
 * would be a second change, which could close what the test opened after the first.
 */
const change = async (call: WorkerNode["call"], volumeId: string) => {
  const path = `/api/volumes/${volumeId}`;
  const { volume } = await call<{ volume: Volume }>("GET", path);
  const { backupPolicyId, backupsSkipped, revision } = volume;
  const next = { backupPolicyId: null, backupsSkipped: "elsewhere", revision };
  const moved = await call<Volume>("PUT", `${path}/backup-policy`, next);
  const back = { backupPolicyId, backupsSkipped, revision: moved.revision };
  return () => call("PUT", `${path}/backup-policy`, back);
};

/** Backs up `world` and gives the backup's ID. A backup of an earlier test can still hold it. */
const backUp = async (node: WorkerNode) => {
  let made = { operationId: "", backupId: "" };
  await expect(async () => {
    made = await node.call("POST", `/api/volumes/${node.world}/backups`);
  }).toPass({ timeout: 20_000 });
  await node.wait(made.operationId);
  return made.backupId;
};

test("never keeps files that nobody looked at @mobile", async ({ page, node }) => {
  let half: Half = { operation: FIRST, held: false, safety: null, available: false };
  let files = 412;
  await stopHalfway(page, node.world, () => half);
  await page.route("**/api/volumes/*/accept-files", async (route) => {
    if (route.request().method() !== "GET") throw new Error("The files were kept");
    const response = await route.fetch();
    const seen = (await response.json()) as { volume: Volume };
    seen.volume.incomplete = { ...half, files, safetyAt: null, starts: [] };
    await route.fulfill({ response, json: seen });
  });
  await page.goto(`${node.paperPath}/volumes`);
  const keep = page.getByRole("button", { name: "Keep the files as they are" });
  const dialog = page.getByRole("alertdialog", { name: "Keep the files as they are?" });
  await keep.click();
  await expect(dialog.getByText("412 files are there now")).toBeVisible();
  half = { ...half, operation: SECOND };
  files = 38;
  const undo = await change(node.call, node.world);
  try {
    await expect(dialog).toBeHidden();
    await expect(page.getByText(MOVED).first()).toBeVisible();
    await keep.click();
    await expect(dialog.getByText("38 files are there now")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Keep the files" })).toBeEnabled();
  } finally {
    await undo();
  }
});

test("closes the restore of a safety backup that is not the latest @mobile", async ({
  page,
  node,
}) => {
  const safety = await backUp(node);
  let undo: () => Promise<unknown> = async () => {};
  try {
    let half: Half = { operation: FIRST, held: false, safety, available: true };
    await stopHalfway(page, node.world, () => half);
    await page.goto(`${node.paperPath}/volumes`);
    await page.getByRole("button", { name: "Restore the safety backup" }).click();
    const dialog = page.getByRole("dialog", { name: "Restore world?" });
    await expect(dialog.getByRole("button", { name: "Restore", exact: true })).toBeEnabled();
    half = { operation: SECOND, held: false, safety: "bak_4rjwbb", available: true };
    undo = await change(node.call, node.world);
    await expect(dialog).toBeHidden();
    await expect(page.getByText(MOVED).first()).toBeVisible();
  } finally {
    await undo();
    await node.call("DELETE", `/api/backups/${safety}`);
  }
});

test("restores into the volume it was sent to repair @mobile", async ({ page, node }) => {
  const backup = await backUp(node);
  const copy = await node.call<Volume>("POST", `/api/projects/${node.project}/volumes`, {
    name: "world-copy",
    capBytes: 64 * 1024 * 1024,
    ownerUid: 1000,
    ownerGid: 1000,
  });
  try {
    let broken = true;
    const half: Half = { operation: FIRST, held: false, safety: null, available: false };
    await stopHalfway(page, copy.id, () => (broken ? half : null));
    const sent: Array<unknown> = [];
    await page.route(`**/api/backups/${backup}/restore`, async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({ status: 202, json: { operationId: FIRST } });
    });
    await page.goto(`${node.projectPath}/volumes`);
    await page.getByRole("link", { name: "Open Backups" }).click();
    const told = page.getByText("Choose a backup for the volume world-copy");
    await expect(told).toBeVisible();
    // A server's own page keeps the destination too.
    await page.goto(
      `${node.paperPath}/backups?project=${node.project}&into=${encodeURIComponent(copy.id)}`,
    );
    await expect(told).toBeVisible();
    await page
      .getByRole("button", { name: /^Backup actions for world/u })
      .first()
      .click();
    await page.getByRole("menuitem", { name: /^Restore/u }).click();
    const dialog = page.getByRole("dialog", { name: "Restore world-copy?" });
    await expect(dialog.getByText("Alloco keeps no copy of those.")).toBeVisible();
    await dialog.getByRole("button", { name: "Restore", exact: true }).click();
    // Until the node answers, the dialog does not close.
    const answered = page.getByRole("dialog", { name: /^Restore of backup from/u });
    await expect(answered).toBeVisible();
    expect(sent).toEqual([{ keepStopped: false, volumeId: copy.id }]);
    await page.keyboard.press("Escape");
    await expect(answered).toBeHidden();
    // Someone else repairs it while the menu is open: the backup does not go to its own volume.
    await page
      .getByRole("button", { name: /^Backup actions for world/u })
      .first()
      .click();
    const restore = page.getByRole("menuitem", { name: /^Restore/u });
    await expect(restore).toBeEnabled();
    broken = false;
    await change(node.call, copy.id);
    await expect(restore).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByText("The volume world-copy no longer needs a restore")).toBeVisible();
    expect(sent).toHaveLength(1);
  } finally {
    await node.call("DELETE", `/api/volumes/${copy.id}`);
    await node.call("DELETE", `/api/backups/${backup}`);
  }
});
