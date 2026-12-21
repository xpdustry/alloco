/**
 * An admin sees the node as somebody else: their pages, nothing beyond them, and no way to act,
 * even where that person may.
 */
import { expect } from "@playwright/test";

import { ADMIN, isCompactViewport, test } from "./harness.ts";

const OPERATOR = "rol_00000000000000000000000002";

test("views the node as an operator, changes nothing and exits @mobile", async ({
  page,
  node,
  playwright,
}) => {
  // A session of its own: viewing changes what every tab of the session sees.
  const api = await playwright.request.newContext({
    baseURL: node.url,
    extraHTTPHeaders: { origin: node.url },
  });
  expect((await api.post("/v1/auth/login", { data: ADMIN })).ok()).toBe(true);
  await page.context().clearCookies();
  await page.context().addCookies((await api.storageState()).cookies);
  await api.dispose();

  const username = `viewed-${Date.now().toString(36)}`;
  const person = await node.call<{ id: string }>("POST", "/v1/people", {
    username,
    password: "just-looking-around",
  });
  const membership = await node.call<{ id: string }>("POST", "/v1/memberships", {
    personId: person.id,
    scope: `project:${node.project}`,
    roleId: OPERATOR,
  });

  await page.goto("/node/people");
  // Without a role on the node, they are under the folded heading.
  await page.getByRole("button", { name: /^Other accounts/u }).click();
  await page.getByRole("button", { name: `Actions for ${username}` }).click();
  await page.getByRole("menuitem", { name: `View as ${username}` }).click();
  const banner = page.getByRole("region", { name: "Viewing as someone else" });
  await expect(banner).toContainText(`Viewing as ${username}, read-only`);
  await expect(page).toHaveURL(new RegExp(`^${node.url}/(?:o/|$)`, "u"));

  const changes: Array<string> = [];
  page.on("request", (request) => {
    // A capability check is a read that takes a body.
    if (request.method() !== "GET" && !request.url().endsWith("/v1/checks"))
      changes.push(`${request.method()} ${request.url()}`);
  });
  await page.goto(node.paperPath);
  await expect(banner).toBeVisible();
  if (isCompactViewport(page)) {
    await page.getByRole("button", { name: "Power actions", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Stop server" }).click();
  } else {
    await page.getByRole("button", { name: "Stop", exact: true }).click();
  }
  await expect(page.getByRole("region", { name: "Notifications" })).toContainText(
    "Viewing is read-only. Exit the view to make changes.",
  );
  expect(changes).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("read-only.png") });

  await banner.getByRole("button", { name: "Exit" }).click();
  await expect(banner).toBeHidden();
  await expect(page).toHaveURL(`${node.url}/node/people`);
  // The node outlives the test: one more member would change what others open on.
  await node.call("DELETE", `/v1/memberships/${membership.id}`);
});
