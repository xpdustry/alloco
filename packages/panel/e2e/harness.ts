import { BuiltInRoles } from "@alloco/contract";
/**
 * Shared Playwright test fixture and helpers against the worker's fake node.
 * Signs in and resolves seeded resources once per worker; fails any flow on unexpected console,
 * page, network, or 4xx/5xx errors unless recorded in `refusals`.
 */
import { expect, test as base, type Locator, type Page } from "@playwright/test";

import { nodeOf } from "./nodes.ts";
import { expectOk, type Session, signIn } from "./session.ts";

/**
 * A refusal or dropped reply a flow provokes on purpose: method, path, and HTTP status
 * (`0` for a dropped network reply, matching `ProblemError` status `0`).
 */
interface Refusal {
  readonly method: string;
  readonly path: string | RegExp;
  readonly status: number;
}

export const pathOf = (url: string) => (URL.canParse(url) ? new URL(url).pathname : url);

/** Signed out, the identity probe answers `401`: the only refusal a flow expects. */
const isExpectedProbe = (url: string, status: number) => status === 401 && url.endsWith("/api/me");

type Named = { readonly id: string; readonly name: string };

const pick = <T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  match: (item: T) => boolean,
  what: string,
) => {
  const found = items.find(match);
  if (found === undefined) throw new Error(`Missing seeded ${what}`);
  return found;
};

const buildNode = async ({ api, url, call, state }: Session) => {
  const status = async (method: string, path: string, data?: unknown) =>
    (await api.fetch(path, { method, ...(data === undefined ? {} : { data }) })).status();

  const { organisations } = await call<{ readonly organisations: ReadonlyArray<Named> }>(
    "GET",
    "/api/orgs",
  );
  const org = pick(organisations, (each) => each.name === "Fake Games", "organisation");
  const { projects } = await call<{ readonly projects: ReadonlyArray<Named> }>(
    "GET",
    `/api/orgs/${org.id}/projects`,
  );
  const project = pick(projects, (each) => each.name === "survival", "project");
  const [{ units }, { volumes }, { recipes }] = await Promise.all([
    call<{ readonly units: ReadonlyArray<Named> }>("GET", `/api/projects/${project.id}/units`),
    call<{ readonly volumes: ReadonlyArray<Named> }>("GET", `/api/projects/${project.id}/volumes`),
    call<{ readonly recipes: ReadonlyArray<Named> }>("GET", "/api/recipes"),
  ]);
  const server = pick(units, () => true, "server");
  const paper = pick(units, (each) => each.name === "paper", "paper server");
  const map = pick(units, (each) => each.name === "map", "map server");
  const world = pick(volumes, (each) => each.name === "world", "world volume");
  const recipe = pick(recipes, (each) => each.name === "Paper", "Paper recipe");

  const wait = async (operationId: string) => {
    await expect
      .poll(
        async () =>
          (await call<{ operation: { state: string } }>("GET", `/api/operations/${operationId}`))
            .operation.state,
        { timeout: 20_000 },
      )
      .toBe("done");
  };

  const content = (path: string) =>
    `/api/units/${paper.id}/files/content?path=${encodeURIComponent(path)}`;
  const orgPath = `/o/${org.id}`;

  return {
    url,
    session: state,
    org: org.id,
    orgName: org.name,
    orgPath,
    project: project.id,
    projectPath: `${orgPath}/projects/${project.id}`,
    server: server.id,
    serverPath: `${orgPath}/servers/${server.id}`,
    paper: paper.id,
    paperPath: `${orgPath}/servers/${paper.id}`,
    map: map.id,
    mapPath: `${orgPath}/servers/${map.id}`,
    world: world.id,
    recipe: recipe.id,
    call,
    status,
    wait,
    deleteUnit: async (id: string) => {
      const { operationId } = await call<{ operationId: string }>("DELETE", `/api/units/${id}`);
      await wait(operationId);
    },
    read: (path: string) => expectOk<string>(api.get(content(path))),
    write: (path: string, data: string | Buffer) =>
      expectOk(
        api.put(content(path), {
          data,
          headers: { "content-type": "application/octet-stream", "if-match": "*" },
        }),
      ),
    remove: async (path: string) =>
      wait(
        (
          await call<{ operationId: string }>("POST", `/api/units/${paper.id}/files/delete`, {
            path,
          })
        ).operationId,
      ),
    /** Uploads `data` in the chunks the node asks for, as large as the editor would refuse. */
    upload: async (path: string, data: Buffer) => {
      const made = await call<{ id: string; chunkBytes: number }>(
        "POST",
        `/api/units/${paper.id}/uploads`,
        { path, totalBytes: data.length, ifMatch: null },
      );
      for (let offset = 0; offset < data.length; offset += made.chunkBytes) {
        await expectOk(
          api.put(`/api/uploads/${made.id}/chunks?offset=${offset}`, {
            data: data.subarray(offset, offset + made.chunkBytes),
            headers: { "content-type": "application/octet-stream" },
          }),
        );
      }
      const { operationId } = await call<{ operationId: string }>(
        "POST",
        `/api/uploads/${made.id}/complete`,
      );
      await wait(operationId);
    },
    unit: async () =>
      (
        await call<{
          unit: {
            revision: number;
            limits: { cpuMillis: number; memoryMiB: number; pidsLimit: number };
          };
        }>("GET", `/api/units/${paper.id}`)
      ).unit,
    patch: (data: unknown) => call("PATCH", `/api/units/${paper.id}`, data),
  };
};

export type WorkerNode = Awaited<ReturnType<typeof buildNode>>;

const isAt = ({ path }: Refusal, url: string) =>
  typeof path === "string" ? path === pathOf(url) : path.test(pathOf(url));

const watchProblems = (page: Page, refusals: ReadonlyArray<Refusal>, problems: Array<string>) => {
  const meant = (method: string, url: string, status: number) =>
    isExpectedProbe(url, status) ||
    refusals.some(
      (refusal) => refusal.method === method && isAt(refusal, url) && refusal.status === status,
    );
  page.on("console", (message) => {
    const url = message.location().url;
    if (message.type() !== "error" || isExpectedProbe(url, 401)) return;
    const logged = (refusal: Refusal) =>
      isAt(refusal, url) &&
      (refusal.status === 0
        ? message.text().includes("ERR_FAILED")
        : message.text().includes(`status of ${refusal.status} `));
    if (refusals.some(logged)) return;
    problems.push(`console: ${message.text()} (${url})`);
  });
  const underWay = new Set<string>();
  page.on("request", (request) => underWay.add(request.url()));
  page.on("requestfinished", (request) => underWay.delete(request.url()));
  /**
   * WebKit does not send what a page fetches while it is being left, and blames access control. A
   * request that was really refused is under way when it says so, and fails by itself after.
   */
  const isUnsent = ({ message }: Error) => {
    const url = `http:/${/^(\S+) due to access control checks\.$/u.exec(message)?.[1] ?? ""}`;
    return url.startsWith(`${new URL(page.url()).origin}/`) && !underWay.has(url);
  };
  page.on("pageerror", (error) => {
    if (!isUnsent(error)) problems.push(`page: ${error.message}`);
  });
  page.on("requestfailed", (request) => {
    underWay.delete(request.url());
    const reason = request.failure()?.errorText ?? "";
    // Navigating away aborts open streams: Chromium says ERR_ABORTED, Firefox NS_BINDING_ABORTED,
    // WebKit "Load request cancelled".
    const aborted = ["ERR_ABORTED", "NS_BINDING_ABORTED", "Load request cancelled"];
    if (aborted.some((each) => reason.includes(each))) return;
    if (reason.includes("ERR_FAILED") && meant(request.method(), request.url(), 0)) return;
    problems.push(`request: ${request.url()} ${reason}`);
  });
  page.on("response", (response) => {
    const method = response.request().method();
    if (response.status() >= 400 && !meant(method, response.url(), response.status())) {
      problems.push(`response: ${response.status()} ${method} ${response.url()}`);
    }
  });
};

export const watched = base.extend<{ refusals: Array<Refusal>; problems: Array<string> }>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this destructuring; it has none.
  refusals: async ({}, use) => use([]),
  problems: [
    async ({ page, refusals }, use) => {
      const problems: Array<string> = [];
      watchProblems(page, refusals, problems);
      await use(problems);
      try {
        expect(problems).toEqual([]);
      } finally {
        // A route handler that still runs would fail the test once its page is gone.
        if (!page.isClosed()) await page.unrouteAll({ behavior: "ignoreErrors" });
      }
    },
    { auto: true },
  ],
});

export const test = watched.extend<object, { node: WorkerNode }>({
  node: [
    async ({ playwright }, use, { parallelIndex }) => {
      const session = await signIn(playwright.request, nodeOf(parallelIndex).url);
      try {
        await use(await buildNode(session));
      } finally {
        await session.api.dispose();
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ node }, use) => use(node.url),
  storageState: async ({ node }, use) => use(node.session),
});

export const isCompactViewport = (page: Page) => (page.viewportSize()?.width ?? 1440) < 768;

export const boxOf = async (locator: Locator) => {
  const box = await locator.boundingBox();
  expect(box, "expected element to have a visible bounding box").not.toBeNull();
  return box!;
};

/** Whether the page lays Chromium's keyboard over itself (ui/viewport.ts), which never pans it. */
export const followsKeyboard = (page: Page) =>
  page.evaluate(() => document.documentElement.dataset["keyboardFollows"] !== undefined);

/**
 * Simulates a soft keyboard that leaves `visible` of the page, or closes it with `null`. Chromium
 * lays it over the page and says how tall it is (VirtualKeyboard API), leaving `top` at 0; elsewhere
 * it shrinks and pans only the visual viewport.
 */
export const setSimulatedKeyboard = async (
  page: Page,
  visible: { readonly height: number; readonly top?: number } | null,
) => {
  await page.evaluate((next) => {
    const view = window.visualViewport;
    if (view === null) return;
    const keyboard = "virtualKeyboard" in navigator ? navigator.virtualKeyboard : null;
    if (
      document.documentElement.dataset["keyboardFollows"] !== undefined &&
      keyboard instanceof EventTarget
    ) {
      const layout = document.documentElement.clientHeight;
      const covered = next === null ? 0 : Math.max(0, layout - (next.top ?? 0) - next.height);
      const rect = new DOMRect(0, layout - covered, innerWidth, covered);
      Object.defineProperty(keyboard, "boundingRect", { value: rect, configurable: true });
      keyboard.dispatchEvent(new Event("geometrychange"));
      return;
    }
    if (next === null) {
      Reflect.deleteProperty(view, "height");
      Reflect.deleteProperty(view, "offsetTop");
    } else {
      Object.defineProperty(view, "height", { value: next.height, configurable: true });
      Object.defineProperty(view, "offsetTop", { value: next.top ?? 0, configurable: true });
    }
    view.dispatchEvent(new Event("resize"));
  }, visible);
};

/** Only the visible height, with the page not panned. */
export const setSimulatedKeyboardHeight = (page: Page, height: number | null) =>
  setSimulatedKeyboard(page, height === null ? null : { height });

const PROPERTIES = "/data/server.properties";

/** Keys alloco keeps in the seeded properties file, which show beside its text. */
export const manageKeys = (page: Page) =>
  patchJson<{ patches: Array<unknown> }>(page, "**/api/units/*/key-patches", (json) => {
    json.patches = [
      {
        target: PROPERTIES,
        format: "properties",
        entries: [{ key: "motd", value: "Hello" }],
        revision: 1,
      },
    ];
  });

/** The seeded properties file, open with a change that is never saved. */
export const openChangedFile = async (page: Page, node: WorkerNode) => {
  await page.goto(`${node.paperPath}/files?file=${encodeURIComponent(PROPERTIES)}`);
  const editor = page.getByRole("textbox", { name: `Contents of ${PROPERTIES}` });
  await expect(editor).toBeVisible();
  await editor.focus();
  await page.keyboard.type("#");
  await expect(page.getByText("Unsaved changes")).toBeAttached();
};

/** Intercepts matching GET replies, mutates the parsed JSON payload in place, and fulfills. */
export const patchJson = <T>(
  page: Page,
  url: Parameters<Page["route"]>[0],
  mutate: (data: T) => void,
  options?: Parameters<Page["route"]>[2],
) =>
  page.route(
    url,
    async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const data = (await response.json()) as T;
      mutate(data);
      await route.fulfill({ response, json: data });
    },
    options,
  );

/** Runs `run` with the page of a token that may only view one organisation, then revokes it. */
export const withToken = async (node: WorkerNode, run: (path: string) => Promise<void>) => {
  const { token } = await node.call<{ readonly token: { readonly id: string } }>(
    "POST",
    "/api/me/tokens",
    {
      name: "e2e-approval",
      grants: [{ scope: `org:${node.org}`, roleId: BuiltInRoles.VIEWER_ROLE_ID }],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
  );
  try {
    await run(`/account/tokens/${token.id}`);
  } finally {
    await node.call("DELETE", `/api/me/tokens/${token.id}`);
  }
};

/** Holds the screen for as long as it takes (`HOLD` in src/shell/arrivals.ts), however slow this machine. */
export const holdLonger = () => {
  const wait = globalThis.setTimeout.bind(globalThis);
  Object.assign(globalThis, {
    setTimeout: (act: TimerHandler, ms?: number, ...args: ReadonlyArray<unknown>) =>
      ms === 1_800 ? 0 : wait(act, ms, ...args),
  });
};
export const holdForever = (page: Page) => page.addInitScript(holdLonger);

/** Holds matching requests until the returned release callback is invoked. */
export const holdRoute = async (
  page: Page,
  url: Parameters<Page["route"]>[0],
  options?: Parameters<Page["route"]>[2],
) => {
  const held = Promise.withResolvers<void>();
  await page.route(
    url,
    async (route) => {
      await held.promise;
      await route.continue();
    },
    options,
  );
  return () => held.resolve();
};

/** A group's heading, whose name also holds the group's count when it shows one. */
export const cardHeading = (page: Page, title: string) =>
  page.getByRole("heading", { name: new RegExp(`^${title}(?: \\d+)?$`, "u") });

/** A group by its heading: the title, its actions and its card. */
export const card = (page: Page, title: string) =>
  page.locator('[data-slot="group"]').filter({ has: cardHeading(page, title) });
