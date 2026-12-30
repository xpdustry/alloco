/**
 * The account's tokens and the forms that hold credentials (integrations, Docker Hub, CrowdSec), at desktop
 * and phone widths: titles that stay whole, limits the server would refuse, and saves that change
 * nothing.
 */
import { expect, type Locator, type Page } from "@playwright/test";

import { boxOf, card, cardHeading, isCompactViewport } from "./harness.ts";
import { probeTouch } from "./touch.ts";
import { assertCleanLayout, checkTaskSurface, test, waitUntilSettled } from "./visualHelpers.ts";

const PHONE = [
  { width: 390, height: 844 },
  { width: 320, height: 640 },
];

const touch = (page: Page) => page.evaluate(() => matchMedia("(pointer: coarse)").matches);

const oneLine = (heading: Locator) =>
  heading.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element.firstChild ?? element);
    return range.getClientRects().length;
  });

test("keeps the Agent tokens title whole and starts a new token at its capped name @mobile", async ({
  page,
}) => {
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const dialog = page.getByRole("dialog", { name: "New token" });
  await checkTaskSurface(dialog);
  const name = dialog.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await name.fill("x".repeat(80));
  await expect(name).toHaveValue("x".repeat(64));
  await expect(dialog.getByRole("button", { name: "Create token" })).toBeEnabled();
  // A phone's sheet closes with the × in its header.
  await dialog
    .getByRole("button", { name: /^(?:Cancel|Close)$/u })
    .last()
    .click();
  await expect(dialog).toBeHidden();

  const tokens = card(page, "Agent tokens");
  const heading = cardHeading(page, "Agent tokens");
  const sizes = isCompactViewport(page) ? PHONE : [page.viewportSize()];
  for (const size of sizes) {
    if (size !== null) await page.setViewportSize(size);
    await waitUntilSettled(page);
    await expect(tokens.getByRole("button", { name: "New token" })).toBeVisible();
    const label = `${size?.width ?? "desktop"}`;
    expect(await oneLine(heading), `${label}: title lines`).toBe(1);
    if (await touch(page)) {
      // A group's head paints its controls at 36 px or more; touch.spec checks their 44 px hit area.
      for (const action of ["Connect agent", "New token"]) {
        const { height } = await boxOf(tokens.getByRole("button", { name: action }));
        expect(height, `${label}: ${action}`).toBeGreaterThanOrEqual(36);
      }
    }
    await assertCleanLayout(page, `account ${label}`);
  }
});

test("saves an integration edit only once something changed", async ({ page, node }) => {
  const name = `Repos ${Date.now().toString(36)}`;
  const { id } = await node.call<{ readonly id: string }>(
    "POST",
    `/v1/orgs/${node.org}/integrations`,
    {
      name,
      kind: "git",
      address: "https://github.com/acme",
      credential: "ghp_account_spec",
    },
  );
  try {
    await page.goto(`${node.orgPath}/integrations`);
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
    await node.call("DELETE", `/v1/orgs/${node.org}/integrations/${id}`);
  }
});

test("adds, edits and removes the Docker Hub account with touch-sized actions @mobile", async ({
  page,
}) => {
  if (isCompactViewport(page)) await page.setViewportSize(PHONE.at(-1)!);
  await page.goto("/node/system");
  const hub = card(page, "Docker Hub");
  // Start anonymous whatever an earlier run left behind.
  if (await hub.getByRole("button", { name: "Remove", exact: true }).isVisible()) {
    await hub.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("button", { name: "Remove account" }).click();
  }
  const add = hub.getByRole("button", { name: "Add account" });
  await expect(add).toBeVisible();
  await add.click();
  const adding = page.getByRole("dialog", { name: "Add Docker Hub account" });
  await checkTaskSurface(adding);
  await adding.getByLabel("Username", { exact: true }).fill("alloco-bot");
  await adding.getByLabel("Access token", { exact: true }).fill("dckr_pat_account_spec");
  await adding.getByRole("button", { name: "Save", exact: true }).click();
  await expect(adding).toBeHidden();
  await expect(hub).toContainText("alloco-bot");

  const edit = hub.getByRole("button", { name: "Edit", exact: true });
  await expect(edit).toBeVisible();
  if (await touch(page)) {
    const { misses } = await probeTouch(page);
    expect(misses.filter(({ name }) => name === "Edit" || name === "Remove")).toEqual([]);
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

test("connects CrowdSec, keeps its key on an edit, and turns it off @mobile", async ({ page }) => {
  if (isCompactViewport(page)) await page.setViewportSize(PHONE.at(-1)!);
  await page.goto("/node/system?section=crowdsec");
  const crowdsec = card(page, "CrowdSec");
  const turnOff = async () => {
    await crowdsec.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(page.getByRole("alertdialog")).toContainText("about a day later");
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Turn off", exact: true })
      .click();
    await expect(crowdsec).toContainText("Off");
  };
  // Start without it whatever an earlier run left behind.
  await expect(crowdsec.getByRole("button", { name: /^(?:Connect|Edit)$/u })).toBeVisible();
  if (await crowdsec.getByRole("button", { name: "Turn off", exact: true }).isVisible()) {
    await turnOff();
  }
  await crowdsec.getByRole("button", { name: "Connect", exact: true }).click();
  const adding = page.getByRole("dialog", { name: "Connect CrowdSec" });
  await checkTaskSurface(adding);
  await expect(adding).toContainText("cscli bouncers add alloco");
  // Nothing listens there.
  await adding.getByLabel("Address", { exact: true }).fill("http://127.0.0.1:9");
  await adding.getByLabel("Bouncer key", { exact: true }).fill("bouncer-key-of-the-spec");
  await adding.getByRole("button", { name: "Save", exact: true }).click();
  await expect(adding).toBeHidden();
  await expect(crowdsec).toContainText("http://127.0.0.1:9");
  await assertCleanLayout(page, "CrowdSec connected");

  await crowdsec.getByRole("button", { name: "Edit", exact: true }).click();
  const editing = page.getByRole("dialog", { name: "Edit CrowdSec" });
  await expect(editing.getByLabel("New bouncer key", { exact: true })).toHaveValue("");
  await editing.getByLabel("Address", { exact: true }).fill("http://127.0.0.1:19");
  const guardPanel = editing.getByRole("switch", { name: /from the panel too/u });
  await expect(guardPanel).not.toBeChecked();
  await guardPanel.click();
  await editing.getByLabel(/^AppSec address/u).fill("http://127.0.0.1:29");
  await editing.getByRole("button", { name: "Save", exact: true }).click();
  await expect(crowdsec).toContainText("http://127.0.0.1:19");
  await expect(crowdsec).toContainText("http://127.0.0.1:29");
  await expect(crowdsec).toContainText(/Bans on the panel\s*On/u);

  await page.goto("/node/health");
  await expect(page.getByText("CrowdSec does not answer")).toBeVisible();

  await page.goto("/node/system?section=crowdsec");
  await turnOff();
});
