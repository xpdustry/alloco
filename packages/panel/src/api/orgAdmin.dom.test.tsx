import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { navigate, paths } from "../navigation/router.ts";
import { json } from "../test/dom.ts";
import { useDeleteOrg, useDeleteRecipe } from "./orgAdmin.ts";
import { createQueryClient } from "./queryClient.ts";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";
const RECIPE = "rcp_01kbx6z1yq8wqz3y3m2v9n4t5r";

/** The node holds every delete until the test answers it. */
const node = () => {
  const state = { answer: () => {}, deletes: 0 };
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method !== "DELETE") return json({ cursor: "1:1", organisations: [], recipes: [] });
    state.deletes += 1;
    return new Promise<Response>((resolve) => {
      state.answer = () => resolve(new Response(null, { status: 204 }));
    });
  });
  return state;
};

/** A page opened at `at` that can delete what it shows; `remove` starts the delete. */
const page = async (at: string, remover: (leave: () => void) => () => void) => {
  navigate(at);
  const leave = vi.fn();
  const seen: { remove?: () => void } = {};
  function Probe() {
    seen.remove = remover(leave);
    return null;
  }
  const client = createQueryClient({ retryDelay: 0 });
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  return {
    leave,
    settled: () => vi.waitFor(() => expect(client.isMutating()).toBe(0)),
    remove: () => act(async () => seen.remove?.()),
    unmount: () => act(async () => root.unmount()),
  };
};

const useOrgDelete = (leave: () => void) => {
  const remove = useDeleteOrg(ORG, leave);
  return () => remove.mutate();
};

const useRecipeDelete = (leave: () => void) => {
  const remove = useDeleteRecipe(leave);
  return () => remove.mutate(RECIPE);
};

describe.each([
  ["an organisation", paths.home(ORG), useOrgDelete],
  ["a recipe", paths.recipe(RECIPE), useRecipeDelete],
] as const)("deleting %s", (_, at, remover) => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("leaves its page once the node answers", async () => {
    const wire = node();
    const view = await page(at, remover);
    await view.remove();
    await vi.waitFor(() => expect(wire.deletes).toBe(1));
    await act(async () => wire.answer());
    await vi.waitFor(() => expect(view.leave).toHaveBeenCalledTimes(1));
    await view.unmount();
  });

  it("leaves the person where they went when they moved on before the node answered", async () => {
    // R3-08: an in-app Back while the delete was out, then its answer.
    const wire = node();
    const view = await page(at, remover);
    await view.remove();
    await vi.waitFor(() => expect(wire.deletes).toBe(1));
    navigate(paths.orgs);
    await act(async () => wire.answer());
    await view.settled();
    expect(view.leave).not.toHaveBeenCalled();
    await view.unmount();
  });
});
