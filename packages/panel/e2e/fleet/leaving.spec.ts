import { expect, type Page } from "@playwright/test";

import { holdForever, holdRoute, isCompactViewport } from "../harness.ts";
import { type FleetNode, test } from "./harness.ts";
import { fileRow, openTab } from "./screens.ts";

const holdsTab = (page: Page) =>
  page.evaluate(() => !dispatchEvent(new Event("beforeunload", { cancelable: true })));

const editFile = async (page: Page, node: FleetNode, file: string) => {
  const { id, name, path, projectPath } = await node.unit("survival");
  const content = `/api/units/${id}/files/content?path=/data/${file}`;
  await page.request.put(content, {
    data: "motd: hello\n",
    headers: { origin: node.url, "content-type": "application/octet-stream", "if-match": "*" },
  });
  await page.goto(projectPath);
  await page.locator(`main a[href="${path}"]`).first().click();
  await openTab(page, "Files");
  await fileRow(page, file).click();
  const editor = page.getByRole("textbox", { name: /^Contents of/u });
  await expect(editor).toContainText("motd: hello");
  await editor.focus();
  await page.keyboard.type("# draft\n");
  await expect.poll(() => holdsTab(page)).toBe(true);
  return { id, name, content, editor, projectPath };
};

/** An open file covers a phone's dock and section bar. */
const leaveFor = (page: Page, to: string) =>
  page.locator(`a[href$="${to}"]`).first().dispatchEvent("click");

const WAYS = [
  ["Back", (page) => page.goBack(), /\/files$/u],
  ["a link to another screen", (page) => leaveFor(page, "/recipes"), /\/recipes$/u],
  ["another tab", (page) => leaveFor(page, "/console"), /\/console$/u],
] as const satisfies ReadonlyArray<readonly [string, (page: Page) => Promise<unknown>, RegExp]>;

for (const [way, leave, arrives] of WAYS)
  test(`asks before ${way} drops unsaved changes @mobile`, async ({ page, node }, { project }) => {
    const { editor } = await editFile(page, node, `leave-${project.name}.yaml`);
    const ask = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });

    await leave(page);
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Keep editing" }).click();
    await expect(ask).toHaveCount(0);
    await expect(page).toHaveURL(/\/files\?/u);
    await expect(editor).toContainText("# draft");

    await leave(page);
    await ask.getByRole("button", { name: "Discard changes" }).click();
    await expect(page).toHaveURL(arrives);
    await expect(ask).toHaveCount(0);
  });

test("asks before closing a file drops unsaved changes @mobile", async ({ page, node }, {
  project,
}) => {
  const file = `close-${project.name}.yaml`;
  const { content, editor } = await editFile(page, node, file);
  const ask = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await closeFile(page);
  await ask.getByRole("button", { name: "Discard changes" }).click();
  await expect(editor).toHaveCount(0);

  await fileRow(page, file).click();
  await expect(editor).toContainText("motd: hello");
  await expect(editor).not.toContainText("# draft");
  await editor.focus();
  await page.keyboard.type("# kept\n");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(`${file} saved`)).toBeVisible();
  await expect.poll(() => holdsTab(page)).toBe(false);
  await closeFile(page);
  await expect(editor).toHaveCount(0);
  expect(await (await page.request.get(content)).text()).toBe("# kept\nmotd: hello\n");
});

const closeFile = (page: Page) =>
  isCompactViewport(page)
    ? page.getByRole("link", { name: /^Back to/u }).click()
    : page.getByRole("button", { name: "Close file" }).click();

const holdSaves = async (page: Page) => {
  const answer = Promise.withResolvers<"save" | "refuse">();
  await page.route(/\/files\/content/u, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    return (await answer.promise) === "save"
      ? route.continue()
      : route.fulfill({
          status: 409,
          contentType: "application/problem+json",
          json: {
            type: "https://alloco.dev/problems/conflict",
            title: "Conflict",
            status: 409,
            code: "node_disk_full",
            detail: "The disk is full.",
          },
        });
  });
  return answer.resolve;
};

const saving = (page: Page) =>
  page.getByRole("alertdialog", { name: "Leave before the save finishes?" });

test("finishes a save after someone leaves the page @mobile", async ({ page, node }, {
  project,
}) => {
  const file = `late-${project.name}.yaml`;
  const { content } = await editFile(page, node, file);
  const answer = await holdSaves(page);
  const aborted: Array<string> = [];
  page.on("requestfailed", (request) => {
    if (request.method() === "PUT") aborted.push(request.url());
  });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await leaveFor(page, "/recipes");
  await saving(page).getByRole("button", { name: "Leave anyway" }).click();
  await expect(page).toHaveURL(/\/recipes$/u);
  answer("save");
  await expect(page.getByText(`${file} saved`)).toBeVisible();
  expect(aborted).toEqual([]);
  expect(await (await page.request.get(content)).text()).toBe("# draft\nmotd: hello\n");
});

for (const [ends, says] of [
  ["save", "saved"],
  ["refuse", "The disk is full."],
] as const)
  test(`tells how a save ended while the next screen loads: ${ends} @mobile`, async ({
    page,
    node,
    refusals,
  }, { project }) => {
    await holdForever(page);
    const file = `${ends}-${project.name}.yaml`;
    const { id } = await editFile(page, node, file);
    if (ends === "refuse")
      refusals.push({ method: "PUT", path: `/api/units/${id}/files/content`, status: 409 });
    const answer = await holdSaves(page);
    const letGo = await holdRoute(page, /RecipeCatalogScreen-[^/]*\.js/u);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const answered = page.waitForResponse((response) => response.request().method() === "PUT");
    await leaveFor(page, "/recipes");
    await saving(page).getByRole("button", { name: "Leave anyway" }).click();
    await expect(page).toHaveURL(/\/recipes$/u);
    answer(ends);
    await answered;
    await expect(page.locator("[data-going]")).toBeAttached();
    letGo();
    await expect(page.getByRole("heading", { level: 1, name: "Recipes" })).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Notifications" }).getByText(says).first(),
    ).toBeVisible();
  });

test("leaves by itself once the save it waits for is done @mobile", async ({ page, node }, {
  project,
}) => {
  const file = `wait-${project.name}.yaml`;
  await editFile(page, node, file);
  const answer = await holdSaves(page);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.goBack();
  await expect(saving(page)).toBeVisible();
  expect(await holdsTab(page)).toBe(true);
  answer("save");
  await expect(page).toHaveURL(/\/files$/u);
  await expect(page.getByText(`${file} saved`)).toBeVisible();
  await expect(saving(page)).toHaveCount(0);
});

test("keeps the changes when the save someone waits for is refused @mobile", async ({
  page,
  node,
  problems,
}, { project }) => {
  const { editor } = await editFile(page, node, `full-${project.name}.yaml`);
  const answer = await holdSaves(page);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.goBack();
  await expect(saving(page)).toBeVisible();
  answer("refuse");
  const ask = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await ask.getByRole("button", { name: "Keep editing" }).click();
  await expect(page).toHaveURL(/\/files\?/u);
  await expect(editor).toContainText("# draft");
  await expect(page.getByText("The disk is full.")).toBeVisible();
  expect(await holdsTab(page)).toBe(true);
  // The refusal above is on purpose.
  expect(problems.splice(0)).toHaveLength(2);
});

test("keeps an open draft while the node cannot refresh the server @mobile", async ({
  page,
  node,
  problems,
}, { project }) => {
  const { editor, id, name } = await editFile(page, node, `draft-${project.name}.yaml`);
  const down = (url: URL) => url.pathname === `/api/units/${id}`;
  await page.route(down, (route) => route.fulfill({ status: 503 }));
  const renameTo = async (next: string) => {
    const { unit } = await node.call<{ unit: { revision: number } }>("GET", `/api/units/${id}`);
    await node.call("PATCH", `/api/units/${id}`, { name: next, revision: unit.revision });
  };
  await renameTo("survival-two");
  const outdated = page.getByText("Could not refresh this server");
  await expect(outdated).toBeVisible();
  await expect(editor).toContainText("# draft");
  await editor.focus();
  await page.keyboard.type("# more\n");

  await page.unroute(down);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(outdated).toHaveCount(0);
  await expect(page).toHaveTitle(/survival-two/u);
  await expect(editor).toContainText("# more");
  await expect(editor).toContainText("# draft");
  await renameTo(name);
  await expect(page).not.toHaveTitle(/survival-two/u);
  // The 503 above is on purpose.
  expect(problems.splice(0).every((each) => each.includes("503"))).toBe(true);
});

test("keeps two tabs responsive with six organisations @mobile", async ({
  page,
  node,
  context,
}) => {
  const { organisations } = await node.call<{ organisations: ReadonlyArray<unknown> }>(
    "GET",
    "/api/orgs",
  );
  const added: Array<string> = [];
  for (let count = organisations.length; count < 6; count += 1) {
    const { id } = await node.call<{ id: string }>("POST", "/api/orgs", {
      name: `Extra ${count}`,
      budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
    });
    added.push(id);
  }
  const second = await context.newPage();
  const streams = new Map([page, second].map((tab) => [tab, 0]));
  for (const tab of streams.keys())
    tab.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/events")
        streams.set(tab, (streams.get(tab) ?? 0) + 1);
    });

  const { id, name, path, projectPath } = await node.unit("lobby");
  for (const tab of streams.keys()) {
    await tab.goto(projectPath);
    await expect(tab.getByRole("main")).toContainText("%");
  }
  for (const tab of streams.keys()) {
    await tab.bringToFront();
    await tab.locator(`main a[href="${path}"]`).first().click();
    await openTab(tab, "Files");
    await expect(tab.getByRole("table")).toBeVisible();
  }
  const renameTo = async (next: string) => {
    const { unit } = await node.call<{ unit: { revision: number } }>("GET", `/api/units/${id}`);
    await node.call("PATCH", `/api/units/${id}`, { name: next, revision: unit.revision });
    for (const tab of streams.keys())
      await expect(tab.getByRole("heading", { level: 1 })).toContainText(next);
  };
  await renameTo("lobby-two");
  await renameTo(name);
  expect([...streams.values()]).toEqual([1, 1]);

  await second.close();
  for (const extra of added) await node.call("DELETE", `/api/orgs/${extra}`);
});
