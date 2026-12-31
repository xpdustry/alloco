import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { watchIdle } from "./idle.ts";
import { ADMIN, BUSY, LIVELY } from "./nodes.ts";
import { signIn } from "./session.ts";

const WATCH_MS = 10_000;
const UPDATES = 25;

const SCREENS = [
  { name: "the home screen", path: "home", nodes: 800 },
  { name: "a project's servers", path: "project", nodes: 1800 },
  { name: "a server's overview", path: "server", nodes: 200 },
  { name: "the budget", path: "budget", nodes: 450 },
] as const;

/** A new console line draws each of the 32 rows in view again, and two or three come in a watch. */
const NODES_PER_LINE = 270;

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
    const { organisations } = await get<{ organisations: ReadonlyArray<Named> }>("/api/orgs");
    const org = organisations[0];
    if (org === undefined) return { org: "", fleets: [] };
    const { projects } = await get<{ projects: ReadonlyArray<Named> }>(
      `/api/orgs/${org.id}/projects`,
    );
    const fleets = await Promise.all(
      projects.map(async (project) => ({
        project: project.id,
        running: (
          await get<{ units: ReadonlyArray<Named> }>(`/api/projects/${project.id}/units`)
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
    org: found.org,
    running: fullest.running.map((unit) => unit.id),
  };
};

test.describe("on a node nobody changes", () => {
  test.use({ baseURL: BUSY.url });

  for (const screen of SCREENS) {
    // One screen in Firefox: no other has failed there without failing in Chromium.
    const tag = screen.path === "budget" ? "@idle" : [];
    test(`keeps ${screen.name} quiet while nobody touches it`, { tag }, async ({ page }) => {
      test.setTimeout(90_000);
      const signedIn = await page.request.post("/api/auth/login", {
        data: ADMIN,
        headers: { origin: BUSY.url },
      });
      expect(signedIn.ok(), `${signedIn.status()} sign in`).toBe(true);
      const paths = await pathsOf(page.request);
      const idle = await watchIdle(page);
      await page.goto(paths[screen.path]);
      await expect(page.getByRole("main")).toBeVisible();
      // The console's history is not new lines, and has all come once it takes a command.
      if (screen.path === "server") {
        await expect(page.locator("[role=log] [data-seq]").first()).toBeVisible();
        await expect(page.getByPlaceholder("Type a command")).toBeVisible();
      }
      // The busy node changes nothing once the tests start (see playwright.config.ts): idle starts
      // once the page's own loading is done, two seconds without a request.
      await expect
        .poll(async () => (await idle(() => page.waitForTimeout(2000))).requests, {
          message: "a quiet page: the busy node is still writing its history, or the page polls",
          timeout: 20_000,
        })
        .toBe(0);

      const did = await idle(() => page.waitForTimeout(WATCH_MS));

      expect.soft(did.endless, "animations that never end").toEqual([]);
      expect.soft(did.frames, "frame callbacks").toBeLessThanOrEqual(5);
      expect.soft(did.requests, "requests").toBeLessThanOrEqual(2);
      expect.soft(did.batches, "DOM updates").toBeLessThanOrEqual(UPDATES);
      // A screen that never loaded, or readings that never came, would pass every budget here.
      expect.soft(did.batches, "readings shown").toBeGreaterThanOrEqual(2);
      expect
        .soft(did.nodes, `changes to the DOM, with ${did.lines} console lines`)
        .toBeLessThanOrEqual(screen.nodes + did.lines * NODES_PER_LINE);
    });
  }
});

interface Run {
  readonly id: string;
  readonly observedState: string | null;
  readonly runtime: { readonly runId: string | null };
}

const isRun = (value: object): value is Run =>
  "id" in value &&
  "observedState" in value &&
  "runtime" in value &&
  typeof value.runtime === "object" &&
  value.runtime !== null &&
  "runId" in value.runtime;

/** The newest run of each of `units` that the page's own reads returned. */
const runsShown = (page: Page, units: ReadonlyArray<string>) => {
  const shown = new Map<string, Run>();
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    if (isRun(value) && units.includes(value.id)) shown.set(value.id, value);
    Object.values(value).forEach(visit);
  };
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (!pathname.startsWith("/api/") || pathname === "/api/events") return;
    if (!(response.headers()["content-type"] ?? "").includes("json")) return;
    response.json().then(visit, () => undefined);
  });
  return shown;
};

const RESTARTS = 6;

/** `reads` counts from the first restart to ten seconds after the last. Today: 4, 3, 4 and 20. */
const READS = [
  { name: "the home screen", path: "home", reads: 8, shows: RESTARTS },
  { name: "a project's servers", path: "project", reads: 20, shows: RESTARTS },
  { name: "a server's overview", path: "server", reads: 20, shows: 1 },
  { name: "the budget", path: "budget", reads: 32, shows: 0 },
] as const;

/** Today: 4. A screen that hears none of the backups reads nothing. */
const BACKUP_READS = { least: 2, most: 12 };

test.describe("on a node whose servers restart and back up", () => {
  test.use({ baseURL: LIVELY.url });
  // Each test leaves every server running and no backup running for the next.
  test.describe.configure({ mode: "serial" });

  const opened = async (page: Page, path: "home" | "project" | "server" | "budget") => {
    const idle = await watchIdle(page);
    const paths = await pathsOf(page.request);
    await page.goto(paths[path]);
    await expect(page.getByRole("main")).toBeVisible();
    await expect
      .poll(async () => (await idle(() => page.waitForTimeout(2000))).requests, {
        message: "a quiet page",
        timeout: 20_000,
      })
      .toBe(0);
    return idle;
  };

  for (const screen of READS) {
    test(`reads ${screen.name} again only for what restarts changed`, async ({
      page,
      playwright,
    }, info) => {
      test.setTimeout(120_000);
      const { api, call, state } = await signIn(playwright.request, LIVELY.url);
      await page.context().addCookies(state.cookies);
      const { running } = await pathsOf(page.request);
      const units = running.slice(0, RESTARTS);
      expect(units, "servers to restart").toHaveLength(RESTARTS);
      const runOf = async (unit: string) =>
        (await call<{ unit: Run }>("GET", `/api/units/${unit}`)).unit.runtime.runId;
      const before = new Map(
        await Promise.all(units.map(async (unit) => [unit, await runOf(unit)] as const)),
      );
      const shown = runsShown(page, units);
      const idle = await opened(page, screen.path);

      const did = await idle(async () => {
        await Promise.all(units.map((unit) => call("POST", `/api/units/${unit}/actions/restart`)));
        await page.waitForTimeout(WATCH_MS);
      });
      info.annotations.push({ type: "idle", description: JSON.stringify(did) });
      expect.soft(did.requests, "requests").toBeLessThanOrEqual(screen.reads);
      // A stream that delivers nothing reads nothing, so the screen must also show the new runs.
      await expect
        .poll(
          () =>
            [...shown.values()].filter(
              (run) => run.observedState === "running" && run.runtime.runId !== before.get(run.id),
            ).length,
          { message: "restarted servers that the screen's reads show running", timeout: 30_000 },
        )
        .toBeGreaterThanOrEqual(screen.shows);
      await pathsOf(page.request);
      await api.dispose();
    });
  }

  test("paces the home screen's reads while every volume backs up", async ({
    page,
    playwright,
  }, info) => {
    test.setTimeout(180_000);
    const { api, call, state } = await signIn(playwright.request, LIVELY.url);
    await page.context().addCookies(state.cookies);
    const { org } = await pathsOf(page.request);
    const { projects } = await call<{ projects: ReadonlyArray<Named> }>(
      "GET",
      `/api/orgs/${org}/projects`,
    );
    const held = await Promise.all(
      projects.map(({ id }) =>
        call<{ volumes: ReadonlyArray<Named> }>("GET", `/api/projects/${id}/volumes`),
      ),
    );
    const volumes = held.flatMap((project) => project.volumes);
    let streams = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/events") streams += 1;
    });
    const idle = await opened(page, "home");
    const before = streams;

    let started = 0;
    const did = await idle(async () => {
      const asked = await Promise.all(
        volumes.map(({ id }) => api.post(`/api/volumes/${id}/backups`)),
      );
      started = asked.filter((answer) => answer.ok()).length;
      await page.waitForTimeout(WATCH_MS);
    });
    info.annotations.push({ type: "idle", description: JSON.stringify({ ...did, started }) });
    expect(started, "backups started").toBeGreaterThanOrEqual(10);
    expect(streams - before, "streams opened while backups run").toBe(0);
    expect.soft(did.requests, "requests").toBeLessThanOrEqual(BACKUP_READS.most);
    expect
      .soft(did.requests, "requests for the backups heard")
      .toBeGreaterThanOrEqual(BACKUP_READS.least);
    await expect
      .poll(
        async () =>
          (
            await call<{ operations: ReadonlyArray<unknown> }>(
              "GET",
              `/api/operations?scope=org:${org}&state=running&limit=1`,
            )
          ).operations.length,
        { message: "backups still running", timeout: 120_000 },
      )
      .toBe(0);
    await api.dispose();
  });
});
