import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, press, typed, until } from "../test/dom.ts";
import { testUnit } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { ImageCard } from "./ImageCard.tsx";

const PROCESS: Schemas["UnitProcess"] = {
  image: "registry.example/paper",
  buildId: null,
  imageDigest: "sha256:" + "0".repeat(64),
  user: null,
  runsAs: { uid: 1000, gid: 1000 },
  entrypoint: null,
  cmd: null,
  workingDir: "/data",
  console: true,
  stopGraceSeconds: null,
  tmpfs: [],
  capAdd: [],
  shmSizeBytes: null,
  readiness: { type: "running" },
};

type Variable = Schemas["Variable"];

const UNIT = testUnit({
  name: "paper",
  recipeId: "rcp_1",
  config: {
    process: PROCESS,
    pinnedRecipeRevisionId: "rcv_1",
    mounts: [{ volumeId: "vol_1", volumeName: "world", target: "/data", readOnly: false }],
  },
});

const V1 = `slug: paper
name: Paper
runtime:
  image: registry.example/paper
  user: { uid: 1000, gid: 1000 }
volumes:
  - { name: world, target: /data }
`;

const YAML: Readonly<Record<string, string>> = {
  rcv_1: V1,
  rcv_2: V1.replace("name: Paper", "name: Paper\nkind: app"),
  rcv_3: `${V1}variables:
  LEVEL_SEED: { required: true, description: The seed the world is made from. }
`,
  rcv_4: `${V1}variables:
  ENABLED: { type: boolean, required: true }
  MODE: { type: choice, options: [easy, hard], default: easy }
`,
  rcv_5: V1.replace("image: registry.example/paper", "image: registry.example/paper:2"),
};

const summary = (number: number) => ({
  id: `rcv_${number}`,
  recipeId: "rcp_1",
  number,
  hash: `h${number}`,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const variable = (key: string, value: string): Variable => ({
  id: `var_${key}`,
  key,
  kind: "value",
  value,
  revision: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const problem = (status: number, detail: string) =>
  new Response(
    JSON.stringify({ type: "https://alloco.dev/problems/x", title: "Refused", status, detail }),
    { status, headers: { "content-type": "application/problem+json" } },
  );

const FAILED_MOVE: Schemas["Operation"] = {
  id: "op_1",
  kind: "unit.update",
  actor: "person:per_01m83gn9e8ef7bz15dxksj99sv",
  state: "failed",
  scope: "project:prj_1",
  error: "the image could not be pulled",
  problem: null,
  steps: [],
  outputCursor: null,
  createdAt: "2026-12-10T02:00:00Z",
  finishedAt: "2026-12-10T02:00:01Z",
};

interface Node {
  readonly allowed: boolean;
  /** The first page of revisions, newest first. */
  readonly listed?: ReadonlyArray<number>;
  readonly own?: ReadonlyArray<Variable>;
  /** What the project's variables answer, until it says otherwise. */
  readonly project?: () => Response | undefined;
  /** What the managed files answer, until it says otherwise. */
  readonly files?: () => Response | undefined;
  /** What the move answers; a plain change by default. */
  readonly move?: () => Response;
}

const serve = (node: Node) => {
  const calls: Array<string> = [];
  const checked = { done: false };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") {
      const answer = await answerChecks(
        request,
        (check) => node.allowed || check.action !== "unit.update",
      );
      checked.done = true;
      return answer;
    }
    calls.push(`${request.method} ${path}`);
    if (path === "/v1/recipes/rcp_1") {
      return json({ cursor: "c", recipe: { id: "rcp_1", name: "Paper" } });
    }
    if (path === "/v1/recipes/rcp_1/revisions") {
      const listed = node.listed ?? [3, 2, 1];
      return json({ cursor: "c", revisions: listed.map(summary), nextBefore: null });
    }
    const revision = /^\/v1\/recipes\/rcp_1\/revisions\/(rcv_\d)$/u.exec(path)?.[1];
    if (revision !== undefined) {
      return json({
        cursor: "c",
        revision: { ...summary(Number(revision.slice(4))), yaml: YAML[revision] },
      });
    }
    if (path === "/v1/units/unt_1/variables")
      return json({ cursor: "c", variables: node.own ?? [] });
    if (path.endsWith("/variables")) {
      return node.project?.() ?? json({ cursor: "c", variables: [] });
    }
    if (path === "/v1/units/unt_1/managed-files") {
      return node.files?.() ?? json({ cursor: "c", files: [] });
    }
    if (path === "/v1/units/unt_1/ports") return json({ cursor: "c", ports: [] });
    if (path === "/v1/operations/op_1") return json({ cursor: "c", operation: FAILED_MOVE });
    if (path === "/v1/units/unt_1" && request.method === "PATCH") {
      calls.push(JSON.stringify(await request.json()));
      return node.move?.() ?? json({ unit: UNIT, operationId: null });
    }
    return json({ cursor: "c" });
  });
  return { calls, checked };
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const mount = async (node: Node, unit = UNIT, seen = " is out") => {
  const { calls, checked } = serve(node);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <ImageCard org="org_1" unit={unit} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  await until(() => expect(host.textContent).toContain(seen));
  return { host, root, calls, checked };
};

const button = (name: string) =>
  [...document.querySelectorAll("button")].find((each) => each.textContent?.trim() === name);

const text = () => document.body.textContent ?? "";

const fieldOf = (key: string) => {
  const label = [...document.querySelectorAll("label")].find((each) => each.textContent === key);
  const field = document.getElementById(label?.htmlFor ?? "");
  if (field === null) throw new Error(`no ${key} field`);
  return field;
};

const noteOf = (field: Element) =>
  document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent ?? "";

const pick = async (field: HTMLElement, label: string) => {
  await act(async () => field.click());
  const option = await vi.waitFor(() => {
    const found = [
      ...document.body.querySelectorAll<HTMLElement>(
        '[data-slot="select-content"][data-open] [role=option]',
      ),
    ].find((each) => each.textContent?.trim() === label);
    if (found === undefined) throw new Error(`no ${label} option yet`);
    return found;
  });
  await act(async () => option.click());
};

const open = async (node: Node, seen = "What changes") => {
  const mounted = await mount(node);
  await until(() => expect(button("Switch revision")).toBeDefined());
  await press(button("Switch revision"));
  await until(() => expect(text()).toContain(seen));
  return mounted;
};

const writesOf = (calls: ReadonlyArray<string>) => calls.filter((call) => !call.startsWith("GET"));

it("shows the revision a server is set to and a newer one, and offers the switch only to whoever may make it", async () => {
  const denied = await mount({ allowed: false });
  expect(denied.host.textContent).toContain("#1");
  await until(() => expect(denied.checked.done).toBe(true));
  await act(async () => undefined);
  expect(button("Switch revision")).toBeUndefined();
  await act(async () => denied.root.unmount());

  const allowed = await mount({ allowed: true });
  await until(() => expect(button("Switch revision")).toBeDefined());
  await act(async () => allowed.root.unmount());
});

it("reads the revision a server is set to by its id, however far behind the list it is", async () => {
  const { root } = await open({ allowed: true, listed: [3, 2] });
  expect(text()).toContain("paper is set to revision #1.");
  expect(button("Switch to #3")).toBeDefined();
  await act(async () => root.unmount());
});

it("offers no switch to a server set to no revision", async () => {
  const loose = testUnit({ ...UNIT, config: { ...UNIT.config, pinnedRecipeRevisionId: null } });
  const { root, checked } = await mount({ allowed: true }, loose, "Recipe");
  await until(() => expect(checked.done).toBe(true));
  await act(async () => undefined);
  expect(button("Switch revision")).toBeUndefined();
  await act(async () => root.unmount());
});

it("moves the server with the values its revision needs, in one request, and says nothing restarts yet", async () => {
  const { root, calls } = await open({ allowed: true }, "Values it needs");
  expect(text()).toContain("Revision #3 (newest)");
  expect(button("Switch to #3")?.disabled).toBe(true);
  const seed = fieldOf("LEVEL_SEED");
  if (!(seed instanceof HTMLInputElement)) throw new Error("LEVEL_SEED is no text field");
  await typed(seed, "alloco");
  await press(button("Switch to #3"));
  await until(() => expect(text()).toContain("paper is set to revision #3"));
  expect(writesOf(calls)).toEqual([
    "PATCH /v1/units/unt_1",
    JSON.stringify({
      revision: UNIT.revision,
      recipeRevisionId: "rcv_3",
      values: { LEVEL_SEED: "alloco" },
    }),
  ]);
  expect(text()).toContain("Nothing restarts now. It applies at the next restart.");
  await act(async () => root.unmount());
});

it("shows the node's refusal at the value it names, until the value is edited", async () => {
  const detail = "LEVEL_SEED must be one of: a, b.";
  const { root, calls } = await open(
    { allowed: true, move: () => problem(422, detail) },
    "Values it needs",
  );
  const seed = fieldOf("LEVEL_SEED");
  if (!(seed instanceof HTMLInputElement)) throw new Error("LEVEL_SEED is no text field");
  await typed(seed, "alloco");
  await press(button("Switch to #3"));
  await until(() => expect(seed.getAttribute("aria-invalid")).toBe("true"));
  expect(noteOf(seed)).toBe(detail);
  expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  await typed(seed, "a");
  expect(seed.getAttribute("aria-invalid")).toBeNull();
  expect(noteOf(seed)).not.toContain(detail);
  await act(async () => root.unmount());
});

it("sends a true/false and a choice as shown, false included, and says why a held value is asked again", async () => {
  const { root, calls } = await open(
    { allowed: true, listed: [4, 3, 2, 1], own: [variable("MODE", "legacy")] },
    "Values it needs",
  );
  const enabled = fieldOf("ENABLED");
  const mode = fieldOf("MODE");
  expect(enabled.textContent).toContain("Choose an option");
  expect(mode.textContent).toContain("easy");
  expect(noteOf(mode)).toContain("Its value now is refused: MODE must be one of");
  expect(button("Switch to #4")?.disabled).toBe(true);
  await pick(enabled, "false");
  await until(() => expect(button("Switch to #4")?.disabled).toBe(false));
  await press(button("Switch to #4"));
  await until(() => expect(text()).toContain("paper is set to revision #4"));
  expect(writesOf(calls)[1]).toBe(
    JSON.stringify({
      revision: UNIT.revision,
      recipeRevisionId: "rcv_4",
      values: { ENABLED: "false", MODE: "easy" },
    }),
  );
  await act(async () => root.unmount());
});

it("lets a value the project may set be left empty when the project cannot be read", async () => {
  const { root, calls } = await open(
    { allowed: true, project: () => problem(403, "Not yours.") },
    "Values it needs",
  );
  expect(noteOf(fieldOf("LEVEL_SEED"))).toContain("Leave empty if the project sets it.");
  await until(() => expect(button("Switch to #3")?.disabled).toBe(false));
  await press(button("Switch to #3"));
  await until(() => expect(text()).toContain("paper is set to revision #3"));
  expect(writesOf(calls)[1]).toBe(
    JSON.stringify({ revision: UNIT.revision, recipeRevisionId: "rcv_3" }),
  );
  await act(async () => root.unmount());
});

it("shows a read that failed with a retry, never a spinner", async () => {
  const failing = { files: true };
  const { root } = await open(
    {
      allowed: true,
      files: () => (failing.files ? problem(500, "The disk is gone.") : undefined),
    },
    "Could not read what the switch needs",
  );
  expect(document.querySelector('[data-slot="spinner"]')).toBeNull();
  expect(button("Switch to #3")?.disabled).toBe(true);
  failing.files = false;
  await press(button("Try again"));
  await until(() => expect(text()).toContain("What changes"));
  expect(text()).not.toContain("Could not read what the switch needs");
  await act(async () => root.unmount());
});

it("says a move whose operation failed did not happen, without promising a restart", async () => {
  const { root } = await open({
    allowed: true,
    listed: [5, 1],
    move: () => json({ unit: UNIT, operationId: "op_1" }),
  });
  await press(button("Switch to #5"));
  await until(() => expect(text()).toContain("paper did not switch to revision #5"));
  expect(text()).not.toContain("It applies at the next restart");
  await act(async () => root.unmount());
});
