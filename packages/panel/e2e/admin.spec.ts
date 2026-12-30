/**
 * Admin forms at their edges: what is wrong is said next to the field, linked to it, and never
 * sent to the node first. Any `4xx` or `5xx` reply fails the flow, so a form that leans on the
 * node to refuse its input shows up here.
 */
import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./harness.ts";

/** The field is marked invalid and names the problem shown beside it. */
const expectProblem = async (field: Locator, problem: string) => {
  await expect(field).toHaveAttribute("aria-invalid", "true");
  const note = await field.getAttribute("aria-describedby");
  expect(note).not.toBeNull();
  // A settings row describes its field first and keeps the problem last.
  await expect(field.page().locator(`[id="${note?.split(" ").at(-1)}"]`)).toHaveText(problem);
};

const noSideScroll = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(0);

test("validates backup policy edits and keeps a longest-named policy inside a phone-wide row @phone", async ({
  page,
  node,
}) => {
  const longest = `${Date.now().toString(36)}-`.padEnd(64, "x");
  const { id } = await node.call<{ id: string }>("POST", `/api/orgs/${node.org}/backup-policies`, {
    name: longest,
    tiers: { daily: 7 },
    destination: { kind: "local" },
  });
  try {
    await page.goto(`${node.orgPath}/settings`);
    const row = page.getByRole("listitem").filter({ hasText: longest });
    await row.scrollIntoViewIfNeeded();
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await noSideScroll(page);

    const actions = page.getByRole("button", { name: "Actions for nightly" });
    await actions.click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    const form = page.getByRole("dialog", { name: "Edit nightly" });
    const daily = form.getByRole("textbox", { name: "Daily backup count" });
    const save = form.getByRole("button", { name: "Save", exact: true });

    await daily.fill("0");
    await expectProblem(daily, "Enter a whole number from 1 to 999.");
    await expect(save).toBeDisabled();
    await daily.fill("10");
    await expect(daily).not.toHaveAttribute("aria-invalid");
    await expect(save).toBeEnabled();

    // An emptied name must not read as the name it replaces.
    const name = form.getByRole("textbox", { name: "Name", exact: true });
    await name.fill("");
    await expect(name).not.toHaveAttribute("placeholder");
    await expectProblem(name, "Enter a policy name.");
    await expect(save).toBeDisabled();
    await expect(name).toHaveAttribute("maxlength", "64");
    await noSideScroll(page);
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(actions).toBeFocused();
  } finally {
    await node.call("DELETE", `/api/backup-policies/${id}`);
  }
});

test("checks the panel hostname, DNS resolvers, and new person username before sending @phone", async ({
  page,
}) => {
  await page.goto("/node");
  const hostname = page.getByRole("textbox", { name: "Panel hostname" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await hostname.fill("not a host");
  await expectProblem(hostname, "Use a full hostname, such as panel.example.org.");
  await expect(save).toBeDisabled();
  // Zones are looked for only once the hostname could be one.
  await expect(page.getByRole("main").getByText("Cloudflare integration")).toHaveCount(0);
  await hostname.fill("panel.example.org");
  await expect(hostname).not.toHaveAttribute("aria-invalid");
  await expect(save).toBeEnabled();
  await hostname.fill("");
  await expect(save).toHaveCount(0);

  const resolvers = page.getByRole("list", { name: "Fallback DNS resolvers" });
  const resolver = (row: number) =>
    page.getByRole("textbox", { name: `Resolver ${row}`, exact: true });
  const saved = await resolvers.getByRole("textbox").count();
  for (let row = saved; row > 0; row--) {
    await page.getByRole("button", { name: `Remove resolver ${row}`, exact: true }).click();
  }
  await expectProblem(resolver(1), "Enter at least one resolver address.");
  await resolver(1).fill("1.1.1.1");
  await page.getByRole("button", { name: "Add resolver" }).click();
  await expect(resolver(2)).toBeFocused();
  await page.keyboard.type("dns.example");
  await expectProblem(resolver(2), "dns.example is not an IP address.");
  await expect(resolver(1)).not.toHaveAttribute("aria-invalid");
  await expect(save).toBeDisabled();
  await resolver(2).fill("2606:4700:4700::1111");
  await expect(resolver(2)).not.toHaveAttribute("aria-invalid");
  await expect(save).toBeEnabled();
  await noSideScroll(page);
  await page.getByRole("button", { name: "Discard" }).click();

  await page.goto("/node/people");
  await page.getByRole("button", { name: "Add person" }).click();
  const username = page.getByRole("dialog").getByRole("textbox", { name: "Username" });
  // One character is unfinished, not wrong.
  await username.fill("a");
  await expect(username).not.toHaveAttribute("aria-invalid");
  await username.fill("Alice");
  await expectProblem(username, "Use lowercase letters only.");
  await username.fill("alice smith");
  await expectProblem(username, "Use only letters, numbers, dots, hyphens, or underscores.");
});
