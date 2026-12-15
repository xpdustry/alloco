/**
 * The account's tokens and the forms that hold credentials (integrations, Docker Hub), at desktop
 * and phone widths: titles that stay whole, limits the server would refuse, and saves that change
 * nothing.
 */
import { expect, type Locator, type Page } from "@playwright/test";

import {
  assertCleanLayout,
  boxOf,
  isCompactViewport,
  checkTaskSurface,
  seededPlaces,
  test,
} from "./visualHelpers.ts";

const PHONE = [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
];

/** Each phone width on the phone project; the desktop as it is. */
const widths = (page: Page) => (isCompactViewport(page) ? PHONE : [page.viewportSize()]);

const touch = (page: Page) =>
  page.evaluate(() => matchMedia("(width < 48rem), (any-pointer: coarse)").matches);

/** A card's heading, whose name also holds the card's count when it shows one. */
const headingOf = (page: Page, title: string) =>
  page.getByRole("heading", { name: new RegExp(`^${title}(?: \\d+)?$`, "u") });

/** A card by its heading. */
const card = (page: Page, title: string) =>
  page.locator('[data-slot="card"]').filter({ has: headingOf(page, title) });

const oneLine = async (heading: Locator) =>
  heading.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element.firstChild ?? element);
    return range.getClientRects().length;
  });

test("keeps the Agent tokens title whole beside its actions @mobile", async ({ page }) => {
  for (const size of widths(page)) {
    if (size !== null) await page.setViewportSize(size);
    await page.goto("/account");
    const tokens = card(page, "Agent tokens");
    const heading = headingOf(page, "Agent tokens");
    await expect(tokens.getByRole("button", { name: "New token" })).toBeVisible();
    const label = `${size?.width ?? "desktop"}`;
    expect(await oneLine(heading), `${label}: title lines`).toBe(1);
    if (await touch(page)) {
      for (const name of ["Connect agent", "New token"]) {
        const { height } = await boxOf(tokens.getByRole("button", { name }));
        expect(height, `${label}: ${name}`).toBeGreaterThanOrEqual(40);
      }
    }
    await assertCleanLayout(page, `account ${label}`);
  }
});

test("starts a new token at its name, capped where the server stops @mobile", async ({ page }) => {
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const dialog = page.getByRole("dialog", { name: "New token" });
  await checkTaskSurface(dialog);
  const name = dialog.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await name.fill("x".repeat(80));
  await expect(name).toHaveValue("x".repeat(64));
  await expect(dialog.getByRole("button", { name: "Create token" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
});

test("saves an integration edit only once something changed @mobile", async ({ page }) => {
  const { orgId, orgPath } = await seededPlaces(page);
  const name = `Repos ${Date.now().toString(36)}`;
  const id = await page.evaluate(
    async ({ org, name }) => {
      const answer = await fetch(`/v1/orgs/${org}/integrations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name,
          kind: "git",
          address: "https://github.com/acme",
          credential: "ghp_account_spec",
        }),
      });
      if (!answer.ok) throw new Error(await answer.text());
      const created: { readonly id: string } = await answer.json();
      return created.id;
    },
    { org: orgId, name },
  );
  try {
    await page.goto(`${orgPath}/integrations`);
    await page.getByRole("button", { name: `Actions for ${name}` }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const dialog = page.getByRole("dialog", { name: `Edit ${name}` });
    await checkTaskSurface(dialog);
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    // Padding alone is trimmed away before saving: still nothing to send.
    await dialog.getByLabel("Name", { exact: true }).fill(` ${name} `);
    await expect(save).toBeDisabled();
    await dialog.getByLabel("Name", { exact: true }).fill(`${name} 2`);
    await expect(save).toBeEnabled();
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("New access token", { exact: true }).fill("ghp_rotated");
    await expect(save).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    await page.evaluate(
      async ({ org, id }) => {
        await fetch(`/v1/orgs/${org}/integrations/${id}`, { method: "DELETE" });
      },
      { org: orgId, id },
    );
  }
});

test("adds, edits and removes the Docker Hub account with touch-sized actions @mobile", async ({
  page,
}) => {
  const size = widths(page).at(-1);
  if (size !== null && size !== undefined) await page.setViewportSize(size);
  await page.goto("/node/system");
  const hub = card(page, "Docker Hub");
  // Start anonymous whatever an earlier run left behind.
  if (await hub.getByRole("button", { name: "Remove", exact: true }).isVisible()) {
    await hub.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("button", { name: "Remove account" }).click();
  }
  const add = hub.getByRole("button", { name: "Add account" });
  await expect(add).toBeVisible();
  if (await touch(page)) expect((await boxOf(add)).height).toBeGreaterThanOrEqual(40);
  await add.click();
  const adding = page.getByRole("dialog", { name: "Add Docker Hub account" });
  await checkTaskSurface(adding);
  await adding.getByLabel("Username", { exact: true }).fill("alloco-bot");
  await adding.getByLabel("Access token", { exact: true }).fill("dckr_pat_account_spec");
  await adding.getByRole("button", { name: "Save", exact: true }).click();
  await expect(adding).toBeHidden();
  await expect(hub).toContainText("alloco-bot");

  const edit = hub.getByRole("button", { name: "Edit", exact: true });
  if (await touch(page)) {
    for (const button of [edit, hub.getByRole("button", { name: "Remove", exact: true })]) {
      expect((await boxOf(button)).height).toBeGreaterThanOrEqual(40);
    }
  }
  await edit.click();
  const editing = page.getByRole("dialog", { name: "Edit Docker Hub account" });
  await checkTaskSurface(editing);
  const save = editing.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeDisabled();
  await editing.getByLabel("Username", { exact: true }).fill("alloco-bot2");
  await expect(save).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(editing).toBeHidden();

  await hub.getByRole("button", { name: "Remove", exact: true }).click();
  await page.getByRole("button", { name: "Remove account" }).click();
  await expect(hub.getByRole("button", { name: "Add account" })).toBeVisible();
  await expect(hub).toContainText("Anonymous pulls");
});
