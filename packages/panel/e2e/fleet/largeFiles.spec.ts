import { expect } from "@playwright/test";

import { test } from "./harness.ts";

test.use({ actionTimeout: 5_000, contextOptions: { reducedMotion: "reduce" } });

const LINES = 400_000;

const log = Buffer.from(
  Array.from({ length: LINES }, (_, index) =>
    index % 5_000 === 0 ? `line ${index} Disk quota exceeded\n` : `line ${index} someone moved\n`,
  ).join(""),
);

test("finds text in the loaded part of a large file @mobile", async ({ page, node }, {
  project,
  outputDir,
}) => {
  const { id, path } = await node.unit("survival");
  const file = `/data/find-${project.name}.log`;
  const made = await node.call<{ id: string; chunkBytes: number }>(
    "POST",
    `/api/units/${id}/uploads`,
    {
      path: file,
      totalBytes: log.length,
      ifMatch: null,
    },
  );
  for (let offset = 0; offset < log.length; offset += made.chunkBytes) {
    const answer = await page.request.put(`/api/uploads/${made.id}/chunks?offset=${offset}`, {
      data: log.subarray(offset, offset + made.chunkBytes),
      headers: { "content-type": "application/octet-stream", origin: node.url },
    });
    expect(answer.ok()).toBe(true);
  }
  await node.call("POST", `/api/uploads/${made.id}/complete`);

  await expect(async () => {
    await page.goto(`${path}/files?file=${encodeURIComponent(file)}`);
    await expect(page.getByRole("note")).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 12_000 });
  const text = page.getByRole("textbox", { name: `Contents of ${file}, read-only` });
  await expect(text).toContainText(`line ${LINES - 1} `);

  await page.getByRole("button", { name: "More file actions" }).click();
  await expect(page.getByRole("menuitem").first()).toHaveText("Find in loaded text");
  await page.getByRole("menuitem", { name: "Find in loaded text" }).click();
  const bar = page.getByRole("search", { name: "Find in text" });
  await expect(bar.getByRole("button", { name: "Show replace" })).toHaveCount(0);
  const field = bar.getByRole("textbox", { name: "Find" });
  await expect(field).toBeFocused();
  await field.fill("disk quota");
  const count = bar.getByText(/^\d+ \/ \d+\+?$/u);
  await expect(count).toBeVisible();
  await expect(text).toContainText("Disk quota exceeded");
  await expect(page.locator(".cm-searchMatch-selected")).toBeInViewport();
  const first = await count.textContent();
  await page.screenshot({ path: `${outputDir}/find.png` });
  await field.press("Enter");
  await expect(count).not.toHaveText(first ?? "");
  await expect(page.locator(".cm-searchMatch-selected")).toBeInViewport();

  await field.press("Escape");
  await expect(bar).toHaveCount(0);
  await expect(page.locator(".cm-searchMatch")).toHaveCount(0);
  await expect(text).toBeFocused();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(field).toBeFocused();
});
