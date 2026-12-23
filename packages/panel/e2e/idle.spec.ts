/**
 * What the panel does while nobody touches it, on a node with thirty running servers. A reading
 * arrives per server every two seconds: a screen that renders once per reading stays cheap, and one
 * that renders once per server per reading held a third of a core in Firefox doing nothing.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { ADMIN } from "./harness.ts";
import { watchIdle } from "./idle.ts";
import { BUSY, LIVELY } from "./nodes.ts";

/** Five readings' worth. */
const WATCH_MS = 10_000;
/** A few commits per reading. One per server per reading is 150. */
const COMMITS = 25;

/**
 * `rendered` is the components a screen may run over those readings: three times what it runs
 * today, and a tenth or less of what one render per server costs.
 */
const SCREENS = [
  { name: "the home screen", path: "home", rendered: 800 },
  { name: "a project's servers", path: "project", rendered: 1800 },
  { name: "a server's overview", path: "server", rendered: 700 },
  { name: "the budget", path: "budget", rendered: 450 },
] as const;

/** The busy node runs thirty, a few of them stopped on purpose. */
const SERVERS = 25;

interface Named {
  readonly id: string;
  readonly observedState?: string;
}

/** The busy node's organisation, its fullest project and one running server, once all run. */
const pathsOf = async (api: APIRequestContext) => {
  const get = async <T>(path: string) => {
    const answer = await api.get(path);
    expect(answer.ok(), `${answer.status()} ${path}`).toBe(true);
    return (await answer.json()) as T;
  };
  const fleetsOf = async () => {
    const { organisations } = await get<{ organisations: ReadonlyArray<Named> }>("/v1/orgs");
    const org = organisations[0];
    if (org === undefined) return { org: "", fleets: [] };
    const { projects } = await get<{ projects: ReadonlyArray<Named> }>(
      `/v1/orgs/${org.id}/projects`,
    );
    const fleets = await Promise.all(
      projects.map(async (project) => ({
        project: project.id,
        running: (
          await get<{ units: ReadonlyArray<Named> }>(`/v1/projects/${project.id}/units`)
        ).units.filter((unit) => unit.observedState === "running"),
      })),
    );
    return { org: org.id, fleets: fleets.toSorted((a, b) => b.running.length - a.running.length) };
  };
  let found = await fleetsOf();
  await expect
    .poll(
      async () => {
        found = await fleetsOf();
        return found.fleets.reduce((total, fleet) => total + fleet.running.length, 0);
      },
      { message: "running servers on the busy node", timeout: 60_000 },
    )
    .toBeGreaterThanOrEqual(SERVERS);
  const fullest = found.fleets[0]!;
  const home = `/o/${found.org}`;
  return {
    home,
    project: `${home}/projects/${fullest.project}`,
    server: `${home}/servers/${fullest.running[0]!.id}`,
    budget: `${home}/budget`,
    running: fullest.running.map((unit) => unit.id),
  };
};

test.describe("on a node nobody changes", () => {
  test.use({ baseURL: BUSY.url });

  for (const screen of SCREENS) {
    test(`keeps ${screen.name} quiet while nobody touches it @idle`, async ({ page }) => {
      test.setTimeout(90_000);
      const signedIn = await page.request.post("/v1/auth/login", {
        data: ADMIN,
        headers: { origin: BUSY.url },
      });
      expect(signedIn.ok(), `${signedIn.status()} sign in`).toBe(true);
      const paths = await pathsOf(page.request);
      const idle = await watchIdle(page);
      await page.goto(paths[screen.path]);
      await expect(page.getByRole("main")).toBeVisible();
      // The busy node changes nothing once the tests start (see playwright.config.ts): idle starts
      // once the page's own loading is done, two seconds without a request.
      await expect
        .poll(async () => (await idle(2000)).requests, {
          message: "a quiet page: the busy node is still writing its history, or the page polls",
          timeout: 20_000,
        })
        .toBe(0);

      const did = await idle(WATCH_MS);

      expect.soft(did.endless, "animations that never end").toEqual([]);
      expect.soft(did.frames, "frame callbacks").toBeLessThanOrEqual(5);
      expect.soft(did.requests, "requests").toBeLessThanOrEqual(2);
      expect.soft(did.commits, "commits").toBeLessThanOrEqual(COMMITS);
      // A screen that never loaded, or readings that never came, would pass every budget here.
      expect.soft(did.commits, "readings shown").toBeGreaterThanOrEqual(2);
      expect.soft(did.rendered, "components rendered").toBeLessThanOrEqual(screen.rendered);
    });
  }
});

interface Run {
  readonly id: string;
  readonly observedState: string | null;
  readonly runtime: { readonly runId: string | null };
}

const isRun = (value: unknown): value is Run =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  "runtime" in value &&
  typeof value.runtime === "object" &&
  value.runtime !== null &&
  "runId" in value.runtime;

/** The newest run of each of `units` the page's own reads have shown, as they arrive. */
const runsShown = (page: Page, units: ReadonlyArray<string>) => {
  const shown = new Map<string, Run>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== "object" || value === null) return;
    if (isRun(value) && units.includes(value.id)) shown.set(value.id, value);
    Object.values(value).forEach(visit);
  };
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (!pathname.startsWith("/v1/") || pathname === "/v1/events") return;
    if (!(response.headers()["content-type"] ?? "").includes("json")) return;
    response.json().then(visit, () => undefined);
  });
  return shown;
};

const runOf = async (api: APIRequestContext, unit: string) => {
  const answer = await api.get(`/v1/units/${unit}`);
  expect(answer.ok(), `${answer.status()} ${unit}`).toBe(true);
  return ((await answer.json()) as { unit: Run }).unit;
};

/** Servers of one project restarted at once, as a deploy or a reconcile after a reboot does. */
const RESTARTS = 6;

/**
 * `reads` is the requests a screen may make over the ten seconds after the last restart is asked:
 * four to six times what it makes today (1, 1, 2 and 2), the restarts' own burst landing while
 * they are asked. Reading whole families, cancelled and spaced, it made 18, 18 to 27, 35 and 20
 * to 30 over a window that held the burst.
 */
const READS = [
  { name: "the home screen", path: "home", reads: 6 },
  { name: "a project's servers", path: "project", reads: 6 },
  { name: "a server's overview", path: "server", reads: 8 },
  { name: "the budget", path: "budget", reads: 8 },
] as const;

/**
 * Reads the home screen may make in the ten seconds after the last of every volume's backups is
 * asked: a node busy with backups changes something every few milliseconds. Paced per query it
 * makes 8 to 12 (17 runs); read for every event, it made 112 over a window that held the asking.
 */
const BACKUP_READS = 24;
/** A screen that heard none of those backups would read nothing at all. */
const BACKUP_LEAST = 5;

test.describe("on a node whose servers restart and back up", () => {
  test.use({ baseURL: LIVELY.url });
  // One test at a time: each leaves every server running and no backup running for the next.
  test.describe.configure({ mode: "serial" });

  for (const screen of READS) {
    test(`reads ${screen.name} again only for what changed @idle`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "the reads are the panel's, whatever the browser");
      test.setTimeout(120_000);
      const signedIn = await page.request.post("/v1/auth/login", {
        data: ADMIN,
        headers: { origin: LIVELY.url },
      });
      expect(signedIn.ok(), `${signedIn.status()} sign in`).toBe(true);
      const paths = await pathsOf(page.request);
      const units = paths.running.slice(0, RESTARTS);
      const before = new Map(
        await Promise.all(
          units.map(
            async (unit) => [unit, (await runOf(page.request, unit)).runtime.runId] as const,
          ),
        ),
      );
      const shown = runsShown(page, units);
      const idle = await watchIdle(page);
      await page.goto(paths[screen.path]);
      await expect(page.getByRole("main")).toBeVisible();
      await expect
        .poll(async () => (await idle(2000)).requests, { message: "a quiet page", timeout: 20_000 })
        .toBe(0);

      for (const unit of units) {
        const restarted = await page.request.post(`/v1/units/${unit}/actions/restart`, {
          headers: { origin: LIVELY.url },
        });
        expect(restarted.ok(), `${restarted.status()} restart`).toBe(true);
      }
      // Counted from the last restart asked: the panel's reads, not the test's own.
      const did = await idle(WATCH_MS);
      expect.soft(did.requests, "requests").toBeLessThanOrEqual(screen.reads);
      // A stream that delivered nothing reads nothing: the screen must also have caught up with
      // every restarted server it shows, each running a new run.
      await expect
        .poll(
          () =>
            [...shown.values()].filter(
              (run) => run.observedState === "running" && run.runtime.runId !== before.get(run.id),
            ).length,
          { message: "restarted servers the screen shows running again", timeout: 30_000 },
        )
        .toBe(units.length);
      // Every server running again, for the next screen.
      await pathsOf(page.request);
    });
  }

  test("keeps the home screen's reads paced @idle", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the reads are the panel's, whatever the browser");
    test.setTimeout(180_000);
    const signedIn = await page.request.post("/v1/auth/login", {
      data: ADMIN,
      headers: { origin: LIVELY.url },
    });
    expect(signedIn.ok(), `${signedIn.status()} sign in`).toBe(true);
    const paths = await pathsOf(page.request);
    const { organisations } = (await (await page.request.get("/v1/orgs")).json()) as {
      organisations: ReadonlyArray<Named>;
    };
    const org = organisations[0]!.id;
    const { projects } = (await (await page.request.get(`/v1/orgs/${org}/projects`)).json()) as {
      projects: ReadonlyArray<Named>;
    };
    const volumes = (
      await Promise.all(
        projects.map(
          async (project) =>
            (
              (await (await page.request.get(`/v1/projects/${project.id}/volumes`)).json()) as {
                volumes: ReadonlyArray<Named>;
              }
            ).volumes,
        ),
      )
    ).flat();
    let streams = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/v1/events") streams += 1;
    });
    const idle = await watchIdle(page);
    await page.goto(paths.home);
    await expect(page.getByRole("main")).toBeVisible();
    await expect
      .poll(async () => (await idle(2000)).requests, { message: "a quiet page", timeout: 20_000 })
      .toBe(0);

    let started = 0;
    for (const volume of volumes) {
      const asked = await page.request.post(`/v1/volumes/${volume.id}/backups`, {
        headers: { origin: LIVELY.url },
      });
      // A volume already busy says so; the others are plenty.
      if (asked.ok()) started += 1;
    }
    expect(started, "backups started").toBeGreaterThanOrEqual(10);
    // Counted from the last backup asked: the panel's reads, not the test's own.
    const opened = streams;
    const did = await idle(WATCH_MS);
    expect.soft(did.requests, "requests").toBeLessThanOrEqual(BACKUP_READS);
    // A stream that keeps failing reads little but its own retries: it must stay open, and the
    // screen must still read for what it hears.
    expect(streams - opened, "streams opened while backups run").toBe(0);
    expect.soft(did.requests, "requests while backups run").toBeGreaterThanOrEqual(BACKUP_LEAST);
    // Every backup over, for whatever runs on this node next.
    await expect
      .poll(
        async () =>
          (
            (await (
              await page.request.get(`/v1/operations?scope=org:${org}&state=running&limit=1`)
            ).json()) as { operations: ReadonlyArray<unknown> }
          ).operations.length,
        { message: "backups still running", timeout: 120_000 },
      )
      .toBe(0);
  });
});
