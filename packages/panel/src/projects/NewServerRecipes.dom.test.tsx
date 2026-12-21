import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { rooted, unmountRoots } from "../test/dom.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { BasicsStep } from "./NewServerBasics.tsx";
import { EMPTY, withRecipe } from "./newServerDraft.ts";
import { PortReach } from "./NewServerNetwork.tsx";
import { SourceStep, useSourceFilter } from "./NewServerSource.tsx";
import { recipeFactsOf } from "./recipeFacts.ts";

const ALLOWED: Capability = { state: "allowed", allowed: true, reason: null };

const DATABASE = `slug: db
name: Database
kind: app
ports:
  - { name: sql, containerPort: 5432 }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 }, description: The superuser's. }
`;

const GAME = `slug: mc
name: Minecraft
ports:
  - { name: game, containerPort: 25565 }
`;

const recipe = (slug: string, name: string, yaml: string): Schemas["Recipe"] => ({
  id: `rcp_${slug}`,
  slug,
  name,
  shareGroups: [],
  builtIn: false,
  revision: 1,
  createdAt: "",
  latestRevision: {
    id: `rrv_${slug}`,
    recipeId: `rcp_${slug}`,
    number: 1,
    hash: "",
    createdAt: "",
    yaml,
  },
});

const rendered = async (node: ReactNode) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = rooted(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>{node}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  return host;
};

const noRange = { org: "org_1", ranges: [], claims: [], ready: true, addRange: ALLOWED };

function Sources({ recipes }: { readonly recipes: ReadonlyArray<Schemas["Recipe"]> }) {
  const filter = useSourceFilter({
    recipes: { state: "loaded", data: recipes },
    builds: { state: "loaded", data: [] },
    older: { more: false, loading: false, error: null, load: () => undefined },
    drafted: null,
    buildList: ALLOWED,
    createBuild: ALLOWED,
    custom: ALLOWED,
  });
  return (
    <SourceStep
      org="org_1"
      filter={filter}
      portsReady
      recipesOnly={false}
      admin
      draft={EMPTY}
      decided={false}
      onRecipe={() => undefined}
      onPreset={() => undefined}
      onImage={() => undefined}
      onBuild={() => undefined}
      onGit={() => undefined}
    />
  );
}

describe("a new server from an app recipe", () => {
  // Capability checks ask the node; none answers here.
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
  });
  afterEach(async () => {
    await unmountRoots();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("warns that players cannot join a game's private port, and says nothing of an app's", async () => {
    const app = recipeFactsOf(DATABASE);
    const appDraft = withRecipe(EMPTY, "rrv_db", app, noRange);
    const quiet = await rendered(
      <PortReach ports={noRange} facts={app} draft={appDraft} change={() => undefined} />,
    );
    expect(quiet.textContent).toBe("");

    const game = recipeFactsOf(GAME);
    const gameDraft = withRecipe(EMPTY, "rrv_mc", game, noRange);
    const warned = await rendered(
      <PortReach ports={noRange} facts={game} draft={gameDraft} change={() => undefined} />,
    );
    expect(warned.textContent).toContain("players cannot join from the internet");
  });

  it("says a generated secret is made up when left empty, and suggests no game's name", async () => {
    const facts = recipeFactsOf(DATABASE);
    const draft = { ...withRecipe(EMPTY, "rrv_db", facts, noRange), source: "recipe" as const };
    const host = await rendered(
      <BasicsStep
        draft={draft}
        set={() => undefined}
        patch={() => undefined}
        usage={undefined}
        recipeVariables={facts.variables}
        recipeKind={facts.kind}
        build={undefined}
        onCustomize={() => undefined}
      />,
    );
    expect(host.textContent).toContain(
      "The superuser's. Leave blank to generate a secret for this server.",
    );
    const name = [...host.querySelectorAll("input")].find((input) => input.placeholder !== "");
    expect(name?.placeholder).toBe("web");
  });

  it("explains and locks custom secret install values when secret.write is denied", async () => {
    const facts = recipeFactsOf(DATABASE);
    const draft = { ...withRecipe(EMPTY, "rrv_db", facts, noRange), source: "recipe" as const };
    const denied = {
      state: "denied" as const,
      allowed: false as const,
      reason: "Requires Reveal and edit stored secrets.",
      error: null,
      retry: () => undefined,
    };
    const host = await rendered(
      <BasicsStep
        draft={draft}
        set={() => undefined}
        patch={() => undefined}
        usage={undefined}
        recipeVariables={facts.variables}
        recipeKind={facts.kind}
        build={undefined}
        secrets={denied}
        onCustomize={() => undefined}
      />,
    );
    expect(host.textContent).toContain(
      "Entering your own value takes “Reveal and edit stored secrets”, which you don't have here.",
    );
    const password = host.querySelector<HTMLInputElement>('input[type="password"]');
    expect(password?.disabled).toBe(true);
  });

  it("lists app recipes apart from game servers", async () => {
    const host = await rendered(
      <Sources recipes={[recipe("db", "Database", DATABASE), recipe("mc", "Minecraft", GAME)]} />,
    );
    const groups = [...host.querySelectorAll("section, [role=group]")].map(
      (group) => group.textContent ?? "",
    );
    const games = groups.find((text) => text.startsWith("Game servers")) ?? "";
    const apps = groups.find((text) => text.startsWith("App recipes")) ?? "";
    expect(games).toContain("Minecraft");
    expect(games).not.toContain("Database");
    expect(apps).toContain("Database");
  });
});
