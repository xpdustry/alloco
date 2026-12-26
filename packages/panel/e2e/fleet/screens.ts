import { expect, type Page } from "@playwright/test";

import type { FleetNode } from "./harness.ts";

/** A server whose latest build failed, so its source shows the reason and the log. */
const failedDeploy = async (node: FleetNode) => {
  const server = await node.createFromGit(`git-${Date.now().toString(36)}`);
  const { operationId } = await node.call<{ operationId: string }>(
    "POST",
    `/v1/units/${server.id}/actions/deploy`,
    { source: { kind: "git", dockerfile: "web.broken.Dockerfile" } },
  );
  expect(await node.ended(operationId)).toBe("failed");
  return server;
};

export const screensOf = async (node: FleetNode) => {
  const [running, stopped, built] = await Promise.all([
    node.unit("survival"),
    node.unit("sandbox"),
    failedDeploy(node),
  ]);
  return [
    ["fleet", "/"] as const,
    ["settings", "/settings"] as const,
    ["project", running.projectPath] as const,
    ["server", running.path] as const,
    ...["console", "files", "mods", "backups", "variables", "volumes", "settings", "network"].map(
      (tab) => [`server ${tab}`, `${running.path}/${tab}`] as const,
    ),
    ["git server", built.path] as const,
    ["git server settings", `${built.path}/settings`] as const,
    ["stopped server", stopped.path] as const,
    ["stopped console", `${stopped.path}/console`] as const,
    ["missing server", "/servers/000000"] as const,
    ["missing page", "/nowhere"] as const,
  ];
};

export const openMenu = async (page: Page) => {
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  // An effect/ui menu ignores the pointer for its first two frames, and Playwright already counts it as visible.
  await expect
    .poll(() =>
      page
        .getByRole("menuitem")
        .first()
        .evaluate((item) => getComputedStyle(item).pointerEvents),
    )
    .not.toBe("none");
};

export const openTab = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Server sections" })
    .getByRole("link", { name, exact: true })
    .click();

export const fileRow = (page: Page, name: string) =>
  page.getByRole("table").getByRole("button", { name, exact: true });

const fromMenu = (action: string) => async (page: Page) => {
  await openMenu(page);
  await page.getByRole("menuitem", { name: action }).click();
};

export const DIALOGS = [
  {
    name: "Browse mods",
    tab: "/mods",
    role: "dialog",
    opener: "Browse mods",
    open: (page: Page) => page.getByRole("button", { name: "Browse mods", exact: true }).click(),
  },
  { name: "Rename", tab: "", role: "dialog", opener: "More actions", open: fromMenu("Rename") },
  {
    name: "Delete",
    tab: "/settings",
    role: "alertdialog",
    opener: "Delete server",
    open: (page: Page) => page.getByRole("button", { name: "Delete server" }).click(),
  },
] as const;
