import { expect, test, type APIRequestContext } from "@playwright/test";

import { watchIdle } from "./idle.ts";
import { ADMIN, BUSY } from "./nodes.ts";

const WATCH_MS = 10_000;
const UPDATES = 25;

const SCREENS = [
  { name: "the home screen", path: "home", nodes: 800 },
  { name: "a project's servers", path: "project", nodes: 1800 },
  { name: "a server's overview", path: "server", nodes: 700 },
  { name: "the budget", path: "budget", nodes: 450 },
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
  };
};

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
    expect.soft(did.nodes, "changes to the DOM").toBeLessThanOrEqual(screen.nodes);
  });
}
