import { expect, type Page } from "@playwright/test";

import { patchJson, type WorkerNode } from "./harness.ts";
import { probeMessages } from "./messages.ts";
import { test, waitUntilSettled } from "./visualHelpers.ts";
import type { Schemas } from "./wire.ts";

const TAGS = { tag: ["@mobile", "@firefox"] };

const AT = "2026-01-01T00:00:00Z";

const patchUnit = (page: Page, change: (unit: Schemas["Unit"]) => void) =>
  patchJson<{ unit: Schemas["Unit"] }>(page, "**/v1/units/*", ({ unit }) => change(unit));

const crash: Schemas["UnitRun"] = {
  id: "run_01m83gn9e8ef7bz15dxksj99sv",
  startedAt: AT,
  exitedAt: AT,
  exitCode: 137,
  cause: "oom",
  hasLogs: false,
  firstSeq: null,
};

interface State {
  readonly path: (node: WorkerNode) => string;
  readonly arrange: (page: Page) => Promise<unknown>;
  readonly title: string;
}

/** Each state a person reads a message about, with the title that shows it is there. */
const STATES: Readonly<Record<string, State>> = {
  "a halted server that ran out of memory": {
    path: ({ paperPath }) => paperPath,
    title: "Ran out of memory",
    arrange: async (page) => {
      await patchUnit(page, (unit) => {
        unit.observedState = "halted";
        unit.runtime.cause = null;
      });
      await patchJson<Schemas["UnitRunList"]>(page, "**/v1/units/*/runs*", (list) => {
        list.runs = [crash];
      });
    },
  },
  "a stopped server whose disk is missing": {
    path: ({ paperPath }) => paperPath,
    title: "Nothing was deleted. Mount it, then try again.",
    arrange: (page) =>
      patchUnit(page, (unit) => {
        unit.observedState = "stopped";
        unit.wantedState = "running";
        unit.runtime.cause =
          "The volume's disk is probably not mounted.\nNothing was deleted. Mount it, then try again.\nIf it is empty on purpose, run:\nalloco volume accept-directory vol_2z800p";
      }),
  },
  "a new memory limit": {
    path: ({ paperPath }) => paperPath,
    title: "The new memory limit is live",
    arrange: (page) =>
      patchUnit(page, ({ config }) => {
        if (config !== null)
          Object.assign(config, {
            restartNotes: [
              { code: "tmp_size_stale", paths: ["/tmp", "/run"], sizeMiB: 256, nextSizeMiB: 512 },
            ],
          });
      }),
  },
  "volumes past their limit": {
    path: () => "/node?check=volume-caps",
    title: "Volumes can grow past their disk limit",
    arrange: (page) =>
      patchJson<Schemas["NodeHealthSnapshot"]>(page, "**/v1/node/health", ({ report }) => {
        report.checks = [
          {
            id: "volume-caps",
            status: "degraded",
            title: "Volumes can grow past their disk limit",
            found: `Alloco cannot confirm the disk limit of world since ${AT}.`,
            effect: "Their servers can use more disk than allowed.",
            // An older check may still have its command inside a sentence.
            fix: "Stop their servers.\nThen run `chattr -R -p 7 /srv/world` on the host.",
            ranAt: AT,
          },
        ];
      }),
  },
  "a failed off-site copy": {
    path: () => "/node/system?section=off-site-copies",
    title: "The last upload failed",
    arrange: async (page) => {
      const bucket = {
        endpoint: "https://s3.example.com",
        region: "eu-west-1",
        bucket: "backups",
        prefix: "",
        accessKeyId: "AKIAEXAMPLE",
      };
      await patchJson<Schemas["NodeSettings"]>(page, "**/v1/system/settings", (settings) => {
        settings.systemBackupS3 = bucket;
      });
      await patchJson<Schemas["OffsiteBackups"]>(page, "**/v1/system/backups/offsite", (state) => {
        state.destination = bucket;
        state.problem = { since: AT, detail: "The bucket refused the access key." };
      });
    },
  },
};

for (const [name, { path, title, arrange }] of Object.entries(STATES)) {
  test(`reads at a glance: ${name}`, TAGS, async ({ page, node }) => {
    await arrange(page);
    await page.goto(path(node));
    await expect(page.getByText(title).first()).toBeVisible();
    await waitUntilSettled(page);
    expect(await page.evaluate(probeMessages)).toEqual([]);
  });
}

test("reads at a glance: a refusal", TAGS, async ({ page, node, refusals }) => {
  const path = `/v1/projects/${node.project}/volumes`;
  refusals.push({ method: "GET", path, status: 403 });
  await page.route(`**${path}`, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "https://alloco.dev/problems/forbidden",
        title: "Forbidden",
        status: 403,
        missing: [
          { kind: "permission", permission: "volumes.manage", scope: `project:${node.project}` },
        ],
      },
    }),
  );
  await page.goto(`${node.projectPath}/volumes`);
  await expect(page.getByRole("alert").first()).toBeVisible();
  await waitUntilSettled(page);
  expect(await page.evaluate(probeMessages)).toEqual([]);
});

test(
  "reads at a glance: an action that fails for the whole node",
  TAGS,
  async ({ page, node, refusals }) => {
    const path = `/v1/units/${node.paper}/actions/restart`;
    refusals.push({ method: "POST", path, status: 503 });
    await page.route(`**${path}`, (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/problem+json",
        json: {
          type: "https://alloco.dev/problems/unavailable",
          title: "Service unavailable",
          status: 503,
          service: "disk",
        },
      }),
    );
    await page.goto(node.paperPath);
    const sheet = page.getByRole("button", { name: /^Power/u });
    const restart = page.getByRole("button", { name: "Restart", exact: true });
    await expect(sheet.or(restart).first()).toBeVisible();
    const onPhone = await sheet.isVisible();
    if (onPhone) await sheet.click();
    await restart.click();
    if (onPhone) await page.getByRole("button", { name: "Restart server" }).click();
    const toast = page.locator(".toast-root");
    await expect(toast).toContainText("Alloco cannot read its data disk");
    await expect(toast).toContainText("Check the disk, then reboot the host.");
    expect(await page.evaluate(probeMessages)).toEqual([]);
  },
);

test("finds the warning that started this check", TAGS, async ({ page, node }) => {
  await page.goto(`${node.projectPath}/volumes`);
  await waitUntilSettled(page);
  expect(await page.evaluate(probeMessages)).toEqual([]);
  await page.locator("main").evaluate((main) => {
    const warning = document.createElement("div");
    warning.className = "text-sm text-warning-foreground";
    const code = document.createElement("code");
    code.textContent = "alloco volume accept-files vol_2z800p";
    warning.append(
      "Incomplete files from restore op_bhgsmt of bak_dtmeqe since 2026-12-26 16:48 UTC. Servers and backups are blocked. Safety backup bak_2gvbp4 is protected. Restore a backup or review with ",
      code,
      ".",
    );
    main.querySelector('[data-slot="card"]')?.append(warning);
  });
  const found = (await page.evaluate(probeMessages)).join("\n");
  expect(found).toContain("names a thing by its ID");
  expect(found).toContain("a moment that is not relative");
  expect(found).toContain("has a command in a sentence");
  if ((page.viewportSize()?.width ?? 0) >= 1024) expect(found).toContain("coloured lines");
});
