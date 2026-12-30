import { BuiltInRoles } from "@alloco/contract";
import { expect, type Page } from "@playwright/test";

import { test, type WorkerNode } from "./harness.ts";
import type { Schemas } from "./wire.ts";

type Token = Schemas["AgentToken"];

const unique = (what: string) => `${what}-${Date.now().toString(36)}`;

const tokenNamed = async (node: WorkerNode, name: string) => {
  const { tokens } = await node.call<{ readonly tokens: ReadonlyArray<Token> }>(
    "GET",
    "/api/me/tokens",
  );
  const found = tokens.find((token) => token.name === name);
  if (found === undefined) throw new Error(`no token ${name}`);
  return found;
};

/** Ticks or unticks a permission in the open dialog's outline once the checks let it be chosen. */
const tick = async (page: Page, label: string) => {
  const dialog = page.getByRole("dialog");
  const custom = dialog.getByRole("button", { name: "Custom permissions" });
  if ((await custom.getAttribute("aria-expanded")) !== "true") await custom.click();
  const unfold = dialog.getByRole("button", { name: "Unfold all" });
  if (await unfold.isVisible()) await unfold.click();
  // By how the row starts: another that brings this permission names it too, further in.
  const row = dialog.getByRole("treeitem", { name: new RegExp(`^${label}`, "u") });
  await expect(row).not.toHaveAttribute("aria-disabled", "true");
  await row.click();
};

test("keeps focus on the role select after a pick by keyboard", async ({ page }) => {
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const dialog = page.getByRole("dialog", { name: "New token" });
  const role = dialog.getByRole("combobox", { name: "Role", exact: true });
  await expect(role).toHaveText("Viewer");
  await role.focus();
  await page.keyboard.press("Enter");
  const option = (name: string) => page.getByRole("option", { name, exact: true });
  // The list takes the focus a moment after it shows: a key pressed before that is lost.
  await expect(option("Viewer")).toBeFocused();
  await expect(option("Operator")).toBeEnabled();
  // Operator sits just above Viewer.
  await page.keyboard.press("ArrowUp");
  await expect(option("Operator")).toHaveAttribute("data-highlighted");
  await page.keyboard.press("Enter");
  await expect(role).toHaveText("Operator");
  await expect(role).toBeFocused();
});

test("mints a token on the Viewer role and edits it as a role", async ({ page, node }) => {
  const name = unique("e2e-token");
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const minting = page.getByRole("dialog", { name: "New token" });
  await minting.getByLabel("Name", { exact: true }).fill(name);
  await expect(minting.getByRole("combobox", { name: "Scope", exact: true })).toHaveText(
    "Node (all orgs)",
  );
  await expect(minting.getByRole("combobox", { name: "Role", exact: true })).toHaveText("Viewer");
  await expect(minting.getByRole("tree")).toHaveCount(0);
  await minting.getByRole("combobox", { name: "Scope", exact: true }).click();
  await page.getByRole("option", { name: node.orgName, exact: true }).click();
  await minting.getByRole("button", { name: "Create token" }).click();
  await page
    .getByRole("dialog", { name: "Token created" })
    .getByRole("button", { name: "Done" })
    .click();
  const org = `org:${node.org}`;
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID },
  ]);

  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const editing = page.getByRole("dialog", { name: `Edit ${name}` });
  await expect(editing.getByRole("combobox", { name: "Role", exact: true })).toHaveText("Viewer");
  await tick(page, "Edit files and create backups");
  const raised = "Viewer + Edit files and create backups";
  await expect(editing.getByRole("combobox", { name: "Role", exact: true })).toHaveText(raised);
  await editing.getByRole("button", { name: "Save changes" }).click();
  await expect(editing).toBeHidden();
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    { scope: org, permission: "files.write" },
  ]);

  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await tick(page, "View console and logs");
  await expect(editing.getByRole("note")).toHaveText("No longer following Viewer.");
  await editing.getByRole("button", { name: "Cancel", exact: true }).click();
});

test("says that permissions could not be checked, and checks them again", async ({
  page,
  refusals,
}) => {
  refusals.push({ method: "POST", path: "/api/checks", status: 503 });
  const checks = "**/api/checks";
  await page.goto("/account");
  const open = page.getByRole("button", { name: "New token" });
  await expect(open).toBeVisible();
  await page.route(checks, (route) =>
    route.request().postData()?.includes("token.mint") === true
      ? route.fulfill({ status: 503, json: { title: "Not now", status: 503 } })
      : route.fallback(),
  );
  await open.click();
  const dialog = page.getByRole("dialog", { name: "New token" });
  await expect(dialog.getByText("Alloco couldn’t check your permissions.")).toBeVisible();
  await page.unroute(checks);
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("combobox", { name: "Role", exact: true })).toHaveText("Viewer");
});

test("does not save over a token that changed while it was edited", async ({ page, node }) => {
  const name = unique("e2e-stale");
  const scope = `org:${node.org}`;
  const viewer = { scope, roleId: BuiltInRoles.VIEWER_ROLE_ID };
  const { token } = await node.call<{ readonly token: Token }>("POST", "/api/me/tokens", {
    name,
    grants: [viewer, { scope, permission: "files.write" }],
    expiresAt: null,
  });
  await page.goto(`/account/tokens/${token.id}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Edit ${name}` });
  await tick(page, "Edit settings");
  const save = dialog.getByRole("button", { name: "Save changes" });
  await expect(save).toBeEnabled();
  await node.call("PATCH", `/api/me/tokens/${token.id}`, { grants: [viewer] });
  await expect(dialog.getByText("This token changed while you were editing")).toBeVisible();
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "Load current" }).click();
  await expect(dialog.getByRole("combobox", { name: "Role", exact: true })).toHaveText("Viewer");
  await tick(page, "Edit settings");
  await save.click();
  await expect(dialog).toBeHidden();
  expect((await tokenNamed(node, name)).grants).toEqual([
    viewer,
    { scope, permission: "settings.write" },
  ]);
});

test("keeps focus on the scope select after a pick by keyboard", async ({ page, node }) => {
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const scope = page
    .getByRole("dialog", { name: "New token" })
    .getByRole("combobox", { name: "Scope", exact: true });
  await scope.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("option", { name: "Node (all orgs)" })).toBeFocused();
  await page.keyboard.type(node.orgName);
  await page.keyboard.press("Enter");
  await expect(scope).toHaveText(node.orgName);
  await expect(scope).toBeFocused();
});

test("mints a token the same as the account, until a date, and lists it so", async ({
  page,
  node,
}) => {
  const name = unique("e2e-mine");
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const minting = page.getByRole("dialog", { name: "New token" });
  await minting.getByLabel("Name", { exact: true }).fill(name);
  await minting.getByRole("button", { name: "Same as my account" }).click();
  await expect(minting.getByText("This token can do nearly everything you can")).toBeVisible();
  await expect(
    minting.getByText(/^It works until \d.*\. Invitations and permissions given with it stay/u),
  ).toBeVisible();
  await expect(minting.getByRole("button", { name: "Never" })).toBeEnabled();
  await minting.getByRole("button", { name: "Create token" }).click();
  await page
    .getByRole("dialog", { name: "Token created" })
    .getByRole("button", { name: "Done" })
    .click();
  const token = await tokenNamed(node, name);
  expect(token.followsOwner).toBe(true);
  expect(token.grants).toEqual([]);
  expect(token.expiresAt).not.toBeNull();
  await expect(page.getByRole("row").filter({ hasText: name })).toContainText(
    "Same as your account",
  );
});

test("counts a permission the token holds through its role on the extend page", async ({
  page,
  node,
}) => {
  const name = unique("e2e-extend");
  const org = `org:${node.org}`;
  const { token } = await node.call<{ readonly token: Token }>("POST", "/api/me/tokens", {
    name,
    grants: [{ scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await page.goto(
    `/account/tokens/${token.id}?add=files.read:${node.org}&add=settings.write:${node.org}`,
  );
  await expect(page.getByText("Already granted")).toHaveCount(1);
  await expect(page.getByRole("checkbox", { name: /^Edit settings on / })).toBeEnabled();
  await page.getByRole("button", { name: "Add 1 permission" }).click();
  await expect(page).toHaveURL(new RegExp(`/account/tokens/${token.id}$`, "u"));
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    { scope: org, permission: "settings.write" },
  ]);
});

test("connects an agent on the Viewer role", async ({ page, node }) => {
  const name = unique("e2e-agent");
  const { code } = await node.call<{ readonly code: string }>("POST", "/api/auth/pairings", {
    name,
  });
  await page.goto("/account/connect");
  await page.getByLabel("Code from the terminal").fill(code);
  await page.getByRole("button", { name: "Continue" }).click();
  const asking = page.getByRole("dialog", { name: `Connect ${name}?` });
  await expect(asking.getByRole("combobox", { name: "Role", exact: true })).toHaveText("Viewer");
  await expect(asking.getByRole("button", { name: "Same as my account" })).toHaveCount(0);
  await asking.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText(`${name} is approved`)).toBeVisible();
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: "node", roleId: BuiltInRoles.VIEWER_ROLE_ID },
  ]);
});

test("shows a running build's step in its row and open log sheet @mobile", async ({
  page,
  node,
}) => {
  const operationId = "op_01j0qp00000000000000000009";
  const build: Schemas["Build"] = {
    id: "bld_01j0qp00000000000000000009",
    projectId: node.project,
    repository: "https://github.com/acme/steps",
    ref: "main",
    context: ".",
    dockerfile: "Dockerfile",
    dockerfileContent: null,
    args: {},
    commit: null,
    integrationId: null,
    imageId: null,
    imageBytes: null,
    imageAvailable: false,
    state: "running",
    error: null,
    operationId,
    actor: "system",
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
  const tags = ["build.prepare", "build.fetch", "build.buildkit", "build.cleanup"];
  let done = 1;
  // The list is read a page at a time, and a running build on its own as well.
  await page.route(`**/api/projects/${node.project}/builds?*`, (route) =>
    route.fulfill({ json: { cursor: "1:1", builds: [build], nextBefore: null } }),
  );
  await page.route(`**/api/builds/${build.id}`, (route) =>
    route.fulfill({ json: { cursor: "1:1", build } }),
  );
  await page.route(`**/api/builds/${build.id}/log*`, (route) =>
    route.fulfill({
      json: {
        entries: [{ seq: 1, text: "fetching" }],
        next: 2,
        epoch: "e",
        reset: false,
        done: true,
      },
    }),
  );
  await page.route(`**/api/operations/${operationId}`, (route) =>
    route.fulfill({
      json: {
        cursor: "1:1",
        operation: {
          id: operationId,
          kind: "build",
          actor: "system",
          state: "running",
          scope: `project:${node.project}`,
          error: null,
          problem: null,
          steps: tags.map((tag, index) => ({
            index,
            tag,
            state: index < done ? "done" : index === done ? "running" : "waiting",
            attempts: index <= done ? 1 : 0,
            startedAt: null,
            finishedAt: null,
          })),
          outputCursor: null,
          createdAt: build.createdAt,
          finishedAt: null,
        },
      },
    }),
  );
  await page.goto(`${node.projectPath}/builds`);
  const row = page.getByRole("button", {
    name: "View log for github.com/acme/steps @ main, Building",
  });
  await expect(page.getByRole("list", { name: "Build history" })).toContainText("Fetching");
  await row.click();
  const sheet = page.getByRole("dialog", { name: /^acme\/steps/u });
  // The step is for the eye: the sheet keeps one name while steps pass.
  await expect(sheet).toHaveAccessibleName(/^acme\/steps\s*Building$/u);
  await expect(sheet.locator("[data-slot=build-stage]")).toHaveText("Fetching");
  done = 3;
  await page.reload();
  await expect(page.getByRole("list", { name: "Build history" })).toContainText("Finishing");
  await row.click();
  await expect(sheet.locator("[data-slot=build-stage]")).toHaveText("Finishing");
  await expect(sheet).toHaveAccessibleName(/^acme\/steps\s*Building$/u);
});
