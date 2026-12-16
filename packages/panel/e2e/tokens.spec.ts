/**
 * Agent tokens that follow roles: minting, editing a role's scope, the extend page and Connect, on
 * the fake node. Then a running build's step, with its log sheet open.
 */
import { BuiltInRoles } from "@alloco/contract/pure";
import { expect, type Page } from "@playwright/test";

import type { components } from "../src/api/schema.d.ts";
import { test, type WorkerNode } from "./harness.ts";

type Token = components["schemas"]["AgentToken"];

const unique = (what: string) => `${what}-${Date.now().toString(36)}`;

const tokenNamed = async (node: WorkerNode, name: string) => {
  const { tokens } = await node.call<{ readonly tokens: ReadonlyArray<Token> }>(
    "GET",
    "/v1/me/tokens",
  );
  const found = tokens.find((token) => token.name === name);
  if (found === undefined) throw new Error(`no token ${name}`);
  return found;
};

const cell = (page: Page, category: string, level: string) =>
  page
    .getByRole("dialog")
    .getByRole("radiogroup", { name: category })
    .getByRole("radio", { name: level });

test("keeps focus on the role select after a pick by keyboard", async ({ page }) => {
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const dialog = page.getByRole("dialog", { name: "New token" });
  await dialog.getByRole("button", { name: "Choose", exact: true }).click();
  const role = dialog.getByLabel("Role to follow");
  await expect(role).toHaveText("Viewer");
  await role.focus();
  await page.keyboard.press("Enter");
  const option = (name: string) => page.getByRole("option", { name });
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
  // It starts read-only: Viewer where the person is.
  await expect(minting.getByText(/^Viewer on .+ \(read-only\)\.$/u)).toBeVisible();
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
  await expect(editing.getByLabel("Role to follow")).toHaveText("Viewer");
  await cell(page, "Data", "Write").click();
  await expect(editing.getByLabel("Role to follow")).toHaveText("Viewer + Data write");
  await expect(editing.getByRole("group", { name: "Scopes on this token" })).toContainText(
    "Viewer + Data write",
  );
  await editing.getByRole("button", { name: "Save changes" }).click();
  await expect(editing).toBeHidden();
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    { scope: org, category: "data", level: "write" },
  ]);

  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await cell(page, "Console", "None").click();
  await expect(editing.getByRole("note")).toHaveText("No longer following Viewer.");
  await editing.getByRole("button", { name: "Cancel", exact: true }).click();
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
  await expect(minting.getByRole("note")).toContainText(
    /^Anyone with this token can do nearly everything you can until \d.*\. Invitations and permissions granted with it survive expiry\.$/u,
  );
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

test("mints a token the same as the account that never expires, warning first", async ({
  page,
  node,
}) => {
  const name = unique("e2e-forever");
  await page.goto("/account");
  await page.getByRole("button", { name: "New token" }).click();
  const minting = page.getByRole("dialog", { name: "New token" });
  await minting.getByLabel("Name", { exact: true }).fill(name);
  await minting.getByRole("button", { name: "Same as my account" }).click();
  await minting.getByRole("button", { name: "Never" }).click();
  await expect(minting.getByText("This token stays active until you revoke it.")).toBeVisible();
  await expect(minting.getByRole("note")).toHaveText(
    "Anyone with this token can do nearly everything you can until you revoke it. Invitations and permissions granted with it survive revocation.",
  );
  await minting.getByRole("button", { name: "Create token" }).click();
  await page
    .getByRole("dialog", { name: "Token created" })
    .getByRole("button", { name: "Done" })
    .click();
  const token = await tokenNamed(node, name);
  expect(token.followsOwner).toBe(true);
  expect(token.expiresAt).toBeNull();
});

test("counts a level the token holds through its role on the extend page", async ({
  page,
  node,
}) => {
  const name = unique("e2e-extend");
  const org = `org:${node.org}`;
  const { token } = await node.call<{ readonly token: Token }>("POST", "/v1/me/tokens", {
    name,
    grants: [{ scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await page.goto(
    `/account/tokens/${token.id}?add=data:read:${node.org}&add=config:write:${node.org}`,
  );
  await expect(page.getByText("Already granted")).toHaveCount(1);
  await expect(page.getByLabel("Read to Write")).toBeVisible();
  await expect(page.getByLabel(/^None to /u)).toHaveCount(0);
  await page.getByRole("button", { name: "Add 1 permission" }).click();
  await expect(page).toHaveURL(new RegExp(`/account/tokens/${token.id}$`, "u"));
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: org, roleId: BuiltInRoles.VIEWER_ROLE_ID },
    { scope: org, category: "config", level: "write" },
  ]);
});

test("connects an agent on the Viewer role", async ({ page, node }) => {
  const name = unique("e2e-agent");
  const { code } = await node.call<{ readonly code: string }>("POST", "/v1/auth/pairings", {
    name,
  });
  await page.goto("/account/connect");
  await page.getByLabel("Code from the terminal").fill(code);
  await page.getByRole("button", { name: "Continue" }).click();
  const asking = page.getByRole("dialog", { name: `Connect ${name}?` });
  await expect(asking.getByText(/^Viewer on .+ \(read-only\)\.$/u)).toBeVisible();
  await expect(asking.getByRole("button", { name: "Same as my account" })).toHaveCount(0);
  await asking.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText(`${name} is approved`)).toBeVisible();
  expect((await tokenNamed(node, name)).grants).toEqual([
    { scope: `org:${node.org}`, roleId: BuiltInRoles.VIEWER_ROLE_ID },
  ]);
});

test("shows a running build's step in its row and open log sheet @mobile", async ({
  page,
  node,
}) => {
  const operationId = "op_01j0qp00000000000000000009";
  const build: components["schemas"]["Build"] = {
    id: "bld_01j0qp00000000000000000009",
    projectId: node.project,
    repository: "https://github.com/acme/steps",
    ref: "main",
    context: ".",
    dockerfile: "Dockerfile",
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
  const tags = ["build.prepare", "build.fetch", "build.buildkit", "build.load", "build.cleanup"];
  let done = 1;
  // The list is read a page at a time, and a running build on its own as well.
  await page.route(`**/v1/projects/${node.project}/builds?*`, (route) =>
    route.fulfill({ json: { cursor: "1:1", builds: [build], nextBefore: null } }),
  );
  await page.route(`**/v1/builds/${build.id}`, (route) =>
    route.fulfill({ json: { cursor: "1:1", build } }),
  );
  await page.route(`**/v1/builds/${build.id}/log*`, (route) =>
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
  await page.route(`**/v1/operations/${operationId}`, (route) =>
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
  await expect(page.getByRole("list", { name: "Build history" })).toContainText("Loading");
  await row.click();
  await expect(sheet.locator("[data-slot=build-stage]")).toHaveText("Loading");
  await expect(sheet).toHaveAccessibleName(/^acme\/steps\s*Building$/u);
});
