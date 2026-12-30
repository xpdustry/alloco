import { expect, type Page } from "@playwright/test";

import { patchJson } from "./harness.ts";
import { test } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

/** What a proxy answers for a node that is gone: nginx, then Cloudflare. */
const GONE = [502, 521] as const;

/** Collects every "Could not load…" that a person could see, however short it shows. */
const watchFailures = (page: Page) =>
  page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(globalThis, { seenFailures: seen });
    const look = () => {
      for (const title of document.querySelectorAll('main [data-slot="alert-title"]'))
        if (title.checkVisibility() && (title.textContent ?? "").startsWith("Could not"))
          seen.add(title.textContent ?? "");
      requestAnimationFrame(look);
    };
    look();
  });

const failuresSeen = (page: Page) =>
  page.evaluate(() => [
    ...((globalThis as { seenFailures?: ReadonlySet<string> }).seenFailures ?? []),
  ]);

for (const status of GONE)
  test(
    `says once that an update is under way, behind a proxy that answers ${status}`,
    { tag: "@mobile" },
    async ({ page, refusals }) => {
      refusals.push(
        { method: "GET", path: /^\/api\//u, status },
        { method: "POST", path: "/api/checks", status },
      );
      await patchJson<Schemas["SystemUpdateStatus"]>(page, "**/api/system/update", (update) => {
        update.inProgress = true;
      });
      // The node announces an update to every page, and this one reloaded since.
      await page.addInitScript(() => sessionStorage.setItem("alloco:updating", `${Date.now()}`));
      await page.goto("/node/system");
      await expect(page.getByRole("progressbar", { name: "Update progress" })).toBeVisible();
      await expect(page.getByText("Uptime", { exact: true })).toBeVisible();
      await watchFailures(page);
      // The proxy keeps the stream open after the node is gone, so only the reads fail.
      const down = /\/api\//u;
      await page.route(down, (route) =>
        route.fulfill({ status, contentType: "text/html", body: "The node is gone" }),
      );
      const notice = page.getByRole("status").filter({ hasText: /^Updating…$/u });
      await expect(notice.first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText("Running version")).toBeVisible();
      await page.unroute(down);
      await expect(notice).toHaveCount(0, { timeout: 10_000 });
      expect(await failuresSeen(page)).toEqual([]);
    },
  );

test("still says what failed when only one read does", async ({ page, node, refusals }) => {
  const path = `/api/projects/${node.project}/volumes`;
  refusals.push({ method: "GET", path, status: 502 });
  await page.route(`**${path}`, (route) => route.fulfill({ status: 502, body: "" }));
  await page.goto(`${node.projectPath}/volumes`);
  await expect(page.getByText("Could not load the volumes")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("still says what failed when the event stream does not open", async ({
  page,
  node,
  refusals,
}) => {
  const path = `/api/projects/${node.project}/volumes`;
  refusals.push(
    { method: "GET", path, status: 502 },
    { method: "GET", path: "/api/events", status: 502 },
  );
  for (const refused of [path, "/api/events?*"])
    await page.route(`**${refused}`, (route) => route.fulfill({ status: 502, body: "" }));
  await page.goto(`${node.projectPath}/volumes`);
  const cut = page.getByRole("status").filter({ hasText: /^Reconnecting…?$/u });
  await expect(cut.first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Could not load the volumes")).toBeVisible({ timeout: 15_000 });
});
