/**
 * A file over the editor's 8 MiB opens read-only: paged from disk, searched whole on the node.
 * A small file stays editable as it was.
 */
import { expect, type Page } from "@playwright/test";

import { assertCleanLayout, test, waitUntilSettled } from "./visualHelpers.ts";

const FOLDER = "/data/archive";
const LOG = `${FOLDER}/2026-12-15.log`;
const LINES = 400_000;
/** Every 40,000th line is an error, so a search finds ten. */
const ERROR_EVERY = 40_000;

const lineOf = (number: number) =>
  number % ERROR_EVERY === 0
    ? `[12:00:00] [Server thread/ERROR]: Could not save chunk ${number}: Disk quota exceeded`
    : `[12:00:00] [Server thread/INFO]: Player${number % 37} moved (tick ${number})`;

const log = () =>
  Buffer.from(`${Array.from({ length: LINES }, (_, index) => lineOf(index + 1)).join("\n")}\n`);

test.beforeAll(async ({ node }) => {
  await node.call("POST", `/api/units/${node.paper}/files/mkdir`, { path: FOLDER });
  const { entries } = await node.call<{ entries: ReadonlyArray<{ name: string }> }>(
    "GET",
    `/api/units/${node.paper}/files?path=${encodeURIComponent(FOLDER)}`,
  );
  // Desktop and phone share a node: the log is uploaded once.
  if (!entries.some((entry) => entry.name === "2026-12-15.log")) await node.upload(LOG, log());
});

const open = async (page: Page, paperPath: string, path: string) => {
  await page.goto(`${paperPath}/files?file=${encodeURIComponent(path)}`);
};

const editor = (page: Page) => page.getByRole("textbox", { name: `Contents of ${LOG}, read-only` });

const searchFor = async (page: Page, text: string) => {
  const box = page.getByRole("searchbox", { name: "Search the whole file" });
  await box.fill(text);
  await box.press("Enter");
  await expect(page.getByRole("list", { name: "Matches" })).toBeVisible();
};

test("pages through a large log read-only from its end, and searches it whole", async ({
  page,
  node,
}) => {
  await open(page, node.paperPath, LOG);
  await expect(page.getByText("Read-only", { exact: true })).toBeVisible();
  await expect(page.getByRole("note")).toContainText("Files over 8 MiB are view-only");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  // A log opens on its newest lines.
  await expect(editor(page)).toContainText(lineOf(LINES));
  await expect(editor(page)).not.toContainText(lineOf(1));
  await waitUntilSettled(page);
  await assertCleanLayout(page, "large log at its end");

  await searchFor(page, "disk quota");
  const matches = page.getByRole("list", { name: "Matches" }).getByRole("button");
  await expect(matches).toHaveCount(LINES / ERROR_EVERY);
  await expect(page.getByRole("status").filter({ hasText: "10 matches" })).toBeVisible();
  await matches.nth(2).click();
  await expect(editor(page)).toContainText(lineOf(3 * ERROR_EVERY));
  await expect(page.getByText("3 / 10 matches")).toBeVisible();
  // Numbered from the match's line: the gutter says where in the file the window is.
  await expect(
    page.locator(".cm-activeLineGutter, .cm-gutterElement").filter({ hasText: /^120000$/u }),
  ).toHaveCount(1);
  // Stepping on reads the next match's page.
  await page.getByRole("button", { name: "Next match" }).click();
  await expect(editor(page)).toContainText(lineOf(4 * ERROR_EVERY));
  await waitUntilSettled(page);
  await assertCleanLayout(page, "large log at a match");

  await page.getByRole("button", { name: "Go to start" }).click();
  await expect(editor(page)).toContainText(lineOf(1));
  await expect(page.getByText(/^Line 1$/u)).toBeVisible();
  await page.getByRole("button", { name: "Go to end" }).click();
  await expect(editor(page)).toContainText(lineOf(LINES));

  // Ranges are what the viewer reads: never the whole file.
  const ranged = await page.request.get(
    `/api/units/${node.paper}/files/download?path=${encodeURIComponent(LOG)}`,
    { headers: { range: "bytes=0-9" } },
  );
  expect(ranged.status()).toBe(206);
  expect(await ranged.text()).toBe("[12:00:00]");
});

test("keeps a small file editable as before", async ({ page, node }) => {
  const SMALL = `${FOLDER}/motd-${test.info().project.name}.txt`;
  await node.write(SMALL, "Welcome to the server!\n");
  await open(page, node.paperPath, SMALL);
  const text = page.getByRole("textbox", { name: `Contents of ${SMALL}` });
  await expect(text).toContainText("Welcome to the server!");
  await expect(page.getByText("Read-only", { exact: true })).toHaveCount(0);
  await text.click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("End");
  await page.keyboard.type(" Have fun.");
  await expect(page.getByText("Unsaved", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Unsaved", { exact: false })).toHaveCount(0);
  expect(await node.read(SMALL)).toBe("Welcome to the server! Have fun.\n");
});

test("fits the read-only viewer and its search on a phone @phone", async ({ page, node }) => {
  await open(page, node.paperPath, LOG);
  // A phone says so with a lock before the folder, still named.
  await expect(page.getByText("Read-only", { exact: true })).toBeAttached();
  await expect(page.getByRole("note")).toContainText("View-only over 8 MiB.");
  await expect(editor(page)).toContainText(lineOf(LINES));
  await waitUntilSettled(page);
  await assertCleanLayout(page, "large log on a phone");

  await searchFor(page, "disk quota");
  await page.getByRole("list", { name: "Matches" }).getByRole("button").first().click();
  // The list folds away so the match has the room.
  await expect(page.getByRole("list", { name: "Matches" })).toBeHidden();
  await expect(editor(page)).toContainText(lineOf(ERROR_EVERY));
  await expect(page.getByRole("button", { name: "Next match" })).toBeInViewport();
  await waitUntilSettled(page);
  await assertCleanLayout(page, "large log match on a phone");
});
