import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { recipeQuery } from "../api/orgAdmin.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { navigate } from "../navigation/router.ts";
import { answerChecks, json, press, setMobile, typed, until } from "../test/dom.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { NewRecipePage } from "./NewRecipePage.tsx";

const TAKEN = {
  type: "https://alloco.dev/problems/conflict",
  title: "Conflict",
  status: 409,
  code: "slug_taken",
  detail: "A recipe named paper already exists.",
};

const GAMES = {
  id: "rcp_games",
  slug: "games",
  name: "Games",
  builtIn: false,
  shareGroups: [{ name: "games", gid: 1000 }],
  revision: 1,
  createdAt: "2026-11-23T00:00:00.000Z",
  latestRevision: {
    id: "rcv_1",
    recipeId: "rcp_games",
    number: 1,
    yaml: "slug: games\nname: Games\nkind: game\nruntime:\n  image: alpine:3\n",
    hash: `sha256:${"1".repeat(64)}`,
    createdAt: "2026-11-23T00:00:00.000Z",
  },
};

const UNAVAILABLE = () => json({ title: "Unavailable", status: 503 }, 503);

/**
 * A node that answers who may make recipes once `ready` settles, and refuses a taken ID once. It
 * can fail to say who may, fail to check a draft, and hand out newer copies of Games.
 */
const node = ({
  allowed = true,
  ready = Promise.resolve(),
  gate = () => true,
  checks = true,
  games = () => GAMES,
}: {
  readonly allowed?: boolean;
  readonly ready?: Promise<void>;
  /** Whether it answers who may make recipes this time. */
  readonly gate?: () => boolean;
  readonly checks?: boolean;
  readonly games?: () => typeof GAMES;
} = {}) => {
  const asked: Array<string> = [];
  let refuse = true;
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    asked.push(`${request.method} ${pathname}`);
    if (pathname === "/v1/checks") {
      await ready;
      return gate() ? answerChecks(request, () => allowed) : UNAVAILABLE();
    }
    if (pathname === "/v1/recipe-checks") return checks ? json({ problems: [] }) : UNAVAILABLE();
    if (pathname === "/v1/recipes/rcp_games") return json({ recipe: games() });
    if (pathname === "/v1/recipes" && request.method === "POST") {
      if (refuse) {
        refuse = false;
        return new Response(JSON.stringify(TAKEN), {
          status: 409,
          headers: { "content-type": "application/problem+json" },
        });
      }
    }
    return json({ title: "Not here", status: 404 }, 404);
  });
  return asked;
};

let root: Root | null = null;

const mount = async (
  at: string,
  { mobile = false, client = createQueryClient({ retryDelay: 0 }) } = {},
) => {
  setMobile(mobile);
  navigate(at);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <NewRecipePage />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
};

const button = (name: RegExp) =>
  [...document.body.querySelectorAll("button")].find((each) => name.test(each.textContent ?? ""));
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const field = (path: string) => {
  const input = document.body.querySelector<HTMLInputElement>(`[data-path="${path}"] input`);
  if (!input) throw new Error(`no field at ${path}`);
  return input;
};

/** Fills a sheet's fields, then closes it with Done. */
const fill = async (row: RegExp, values: Readonly<Record<string, string>>) => {
  await until(() => expect(button(row)).toBeDefined());
  await press(button(row));
  await until(() => expect(dialog()).not.toBeNull());
  for (const [path, value] of Object.entries(values)) await typed(field(path), value);
  await press(button(/^Done$/u));
  await until(() => expect(dialog()).toBeNull());
};

const review = async () => {
  await press(button(/^Review and create$/u));
  await until(() => expect(dialog()).not.toBeNull());
};

describe("a new recipe", () => {
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("says ID where the node refuses a taken one, and drops that refusal once the draft changes", async () => {
    node();
    await mount("/node/recipes/new");
    await fill(/^Name/u, { name: "Paper" });
    await fill(/^Container/u, { "runtime.image": "eclipse-temurin:25-jre" });
    await review();
    await until(
      () => expect(button(/^Create recipe$/u)?.hasAttribute("disabled")).toBe(false),
      2000,
    );
    await press(button(/^Create recipe$/u));
    await until(() => expect(dialog()?.textContent).toContain("That ID is already in use."));
    await press(button(/^Keep editing$/u));
    await until(() => expect(dialog()).toBeNull());
    await fill(/^Name/u, { name: "Paper 2" });
    await review();
    expect(dialog()?.textContent).not.toContain("already in use");
  });

  it("names a name of only spaces before Create", async () => {
    node();
    await mount("/node/recipes/new");
    await fill(/^Name/u, { name: "   ", slug: "spaces" });
    await fill(/^Container/u, { "runtime.image": "alpine:3" });
    await review();
    expect(dialog()?.textContent).toContain("Use letters or digits in the name, not only spaces.");
    expect(button(/^Create recipe$/u)?.hasAttribute("disabled")).toBe(true);
  });

  it("asks for no server's draft until it knows who is asking", async () => {
    let settle = () => {};
    const asked = node({
      allowed: false,
      ready: new Promise<void>((resolve) => (settle = resolve)),
    });
    await mount("/node/recipes/new?from=unt_01m83gn9e8ef7bz15dxksj99sv");
    await until(() => expect(asked).toContain("POST /v1/checks"));
    expect(asked.some((each) => each.includes("recipe-draft"))).toBe(false);
    await act(async () => settle());
    await until(() => expect(document.body.textContent).toContain("You cannot make recipes"));
    expect(asked.some((each) => each.includes("recipe-draft"))).toBe(false);
  });

  it("names the share groups a copy takes in its review", async () => {
    node();
    await mount("/node/recipes/new?copy=rcp_games");
    await until(() => expect(button(/^Review and create$/u)).toBeDefined());
    await review();
    expect(dialog()?.textContent).toContain("It also takes Games's share groups:");
    expect(dialog()?.textContent).toContain("games:1000");
  });

  it("starts with its kind written out, since a server keeps it for good", async () => {
    node();
    await mount("/node/recipes/new");
    await until(() => expect(button(/^YAML$/u)).toBeDefined());
    await press(button(/^YAML$/u));
    await until(() => expect(document.body.textContent).toContain("kind: game"), 3000);
  });

  it("names why Create cannot make the recipe, even when the node could not check it", async () => {
    const asked = node({ checks: false });
    await mount("/node/recipes/new");
    await fill(/^Name/u, { name: "Bad", slug: "Bad ID" });
    await fill(/^Container/u, { "runtime.image": "alpine:3" });
    await review();
    expect(dialog()?.textContent).toContain(
      "Use lowercase letters, digits and dashes, starting with a letter or digit, 63 at most.",
    );
    expect(button(/^Create recipe$/u)?.hasAttribute("disabled")).toBe(true);
    expect(asked).not.toContain("POST /v1/recipes");
  });

  it("copies the recipe as it is now, not as an older answer had it, and keeps that copy", async () => {
    const at = (number: number, image: string, group: string) => ({
      ...GAMES,
      builtIn: false,
      shareGroups: [{ name: group, gid: 1000 + number }],
      latestRevision: {
        ...GAMES.latestRevision,
        number,
        yaml: GAMES.latestRevision.yaml.replace("alpine:3", image),
      },
    });
    let now = at(4, "memcached:1", "shared");
    node({ games: () => now });
    const client = createQueryClient({ retryDelay: 0 });
    // Revision 3, as an earlier visit left it: cached, and stale by now.
    client.setQueryData(
      recipeQuery("rcp_games").queryKey,
      { cursor: "", recipe: at(3, "redis:7", "storage") },
      {
        updatedAt: 0,
      },
    );
    await mount("/node/recipes/new?copy=rcp_games", { client });
    await until(() => expect(button(/^Review and create$/u)).toBeDefined());
    expect(document.body.textContent).toContain("A copy of Games, revision 4.");
    expect(button(/^Container/u)?.textContent).toContain("memcached:1");
    now = at(5, "valkey:8", "later");
    await act(async () => client.invalidateQueries());
    await review();
    expect(dialog()?.textContent).toContain("shared:1004");
    expect(dialog()?.textContent).not.toContain("later");
    expect(document.body.textContent).toContain("A copy of Games, revision 4.");
  });

  it("says when the form cannot rename a copy, keeping the source's YAML", async () => {
    const yaml = `${GAMES.latestRevision.yaml}  cmd: [${Array(6000).fill("a").join(",")}]\n`;
    node({ games: () => ({ ...GAMES, latestRevision: { ...GAMES.latestRevision, yaml } }) });
    await mount("/node/recipes/new?copy=rcp_games");
    await until(() => expect(button(/^Review and create$/u)).toBeDefined());
    expect(document.body.textContent).toContain("This copy keeps the name and ID of Games");
    expect(document.body.textContent).toContain("make it in the YAML editor");
  });

  it("keeps a way back on a phone, and offers to ask again when the node could not say who may", async () => {
    let answers = false;
    node({ gate: () => answers });
    await mount("/node/recipes/new", { mobile: true });
    await until(() =>
      expect(document.body.textContent).toContain("Could not check whether you may make recipes"),
    );
    expect(document.body.querySelector('[aria-label="Back to recipes"]')).not.toBeNull();
    answers = true;
    await press(button(/retry|try again/iu));
    await until(() => expect(button(/^Review and create$/u)).toBeDefined());
    expect(document.body.querySelector('[aria-label="Back to recipes"]')).not.toBeNull();
    expect(document.body.textContent?.match(/Not saved yet/gu) ?? []).toHaveLength(1);
  });

  it("never starts a copy from an old answer when reading the recipe again fails", async () => {
    let fails = true;
    node({ games: () => GAMES });
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", async (request: Request) =>
      fails && new URL(request.url).pathname === "/v1/recipes/rcp_games"
        ? json({ title: "Unavailable", status: 503 }, 503)
        : fetched(request),
    );
    const client = createQueryClient({ retryDelay: 0 });
    const old = { ...GAMES, latestRevision: { ...GAMES.latestRevision, number: 3 } };
    client.setQueryData(
      recipeQuery("rcp_games").queryKey,
      { cursor: "", recipe: old },
      { updatedAt: 0 },
    );
    await mount("/node/recipes/new?copy=rcp_games", { client });
    await until(() => expect(button(/try again/iu)).toBeDefined(), 5000);
    expect(button(/^Review and create$/u)).toBeUndefined();
    expect(document.body.textContent).not.toContain("revision 3");
    fails = false;
    await press(button(/try again/iu));
    await until(() => expect(button(/^Review and create$/u)).toBeDefined());
    expect(document.body.textContent).toContain("A copy of Games, revision 1.");
  });
});
