/**
 * Admin forms at their edges: what is wrong is said next to the field, linked to it, and never
 * sent to the node first. Any `4xx` or `5xx` reply fails the flow, so a form that leans on the
 * node to refuse its input shows up here.
 */
import {
  expect,
  test as base,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { nodeOf } from "./nodes.ts";

const ADMIN = { username: "admin", password: "alloco-fake-admin" };

const test = base.extend<{ refused: Array<string> }>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring; it has none.
  baseURL: async ({}, use, testInfo) => use(nodeOf(testInfo.parallelIndex).url),
  refused: [
    async ({ page }, use) => {
      const refused: Array<string> = [];
      page.on("response", (response) => {
        if (response.status() >= 400 && !response.url().endsWith("/v1/me")) {
          refused.push(`${response.status()} ${response.request().method()} ${response.url()}`);
        }
      });
      page.on("pageerror", (error) => refused.push(`page: ${error.message}`));
      await use(refused);
      expect(refused).toEqual([]);
    },
    { auto: true },
  ],
});

const signIn = async (request: APIRequestContext) => {
  const origin = nodeOf(test.info().parallelIndex).url;
  const answer = await request.post("/v1/auth/login", { data: ADMIN, headers: { origin } });
  expect(answer.ok()).toBe(true);
  const orgs = (await (await request.get("/v1/orgs")).json()) as {
    organisations: Array<{ id: string; name: string }>;
  };
  return { origin, org: orgs.organisations.find((each) => each.name === "Fake Games")?.id ?? "" };
};

/** Signs the page in, as the API request context already is. */
const open = async (page: Page, request: APIRequestContext, path: string) => {
  await page.context().addCookies((await request.storageState()).cookies);
  await page.goto(path);
};

/** The field is marked invalid and names the problem shown beside it. */
const expectProblem = async (field: Locator, problem: string) => {
  await expect(field).toHaveAttribute("aria-invalid", "true");
  const note = await field.getAttribute("aria-describedby");
  expect(note).not.toBeNull();
  await expect(field.page().locator(`[id="${note}"]`)).toHaveText(problem);
};

const noSideScroll = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(0);

test("explains a backup policy's invalid keep count and emptied name @mobile", async ({
  page,
  request,
}) => {
  const { org } = await signIn(request);
  await open(page, request, `/o/${org}/settings`);
  await page.getByRole("button", { name: /^nightly\b/u }).click();
  const daily = page.getByRole("textbox", { name: "Daily backup count" });
  const form = page.locator("form").filter({ has: daily });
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
});

test("keeps a longest-named backup policy inside a phone-wide row @mobile", async ({
  page,
  request,
}) => {
  const { org, origin } = await signIn(request);
  const name = `${Date.now().toString(36)}-`.padEnd(64, "x");
  const created = await request.post(`/v1/orgs/${org}/backup-policies`, {
    headers: { origin },
    data: { name, tiers: { daily: 7 }, destination: { kind: "local" } },
  });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await open(page, request, `/o/${org}/settings`);
    const row = page.getByRole("button", { name: new RegExp(`^${name}`, "u") });
    await row.scrollIntoViewIfNeeded();
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await noSideScroll(page);
  } finally {
    await request.delete(`/v1/backup-policies/${id}`, { headers: { origin } });
  }
});

test("checks the panel hostname and DNS resolvers before sending them @mobile", async ({
  page,
  request,
}) => {
  await signIn(request);
  await open(page, request, "/node");
  const hostname = page.getByRole("textbox", { name: "Panel hostname" });
  const gateway = page.locator("form").filter({ has: hostname });
  await hostname.fill("not a host");
  await expectProblem(hostname, "Use a full hostname, such as panel.example.org.");
  await expect(gateway.getByRole("button", { name: "Save" })).toBeDisabled();
  // Zones are looked for only once the hostname could be one.
  await expect(gateway.getByText("Cloudflare integration")).toHaveCount(0);
  await hostname.fill("panel.example.org");
  await expect(hostname).not.toHaveAttribute("aria-invalid");
  await expect(gateway.getByRole("button", { name: "Save" })).toBeEnabled();
  await hostname.fill("");

  const resolvers = page.getByRole("textbox", { name: "Fallback DNS resolvers" });
  const dns = page.locator("form").filter({ has: resolvers });
  await resolvers.fill("");
  await expectProblem(resolvers, "List one to four resolver addresses.");
  await resolvers.fill("1.1.1.1, dns.example");
  await expectProblem(resolvers, "dns.example is not an IP address.");
  await expect(dns.getByRole("button", { name: "Save" })).toBeDisabled();
  await resolvers.fill("1.1.1.1, 2606:4700:4700::1111");
  await expect(resolvers).not.toHaveAttribute("aria-invalid");
  await expect(dns.getByRole("button", { name: "Save" })).toBeEnabled();
  await noSideScroll(page);
});

test("says what to fix in a new person's username @mobile", async ({ page, request }) => {
  await signIn(request);
  await open(page, request, "/node/people");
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
