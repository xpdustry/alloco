import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyEvent } from "../api/events.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, setMobile, until } from "../test/dom.ts";
import { ADA } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { OrgPage } from "./OrgPage.tsx";

const ORG = "org_01kbx6z1yq8wqz3y3m2v9n4t5a";

/** The node answers the organisation until it is `deleted`, then says it is not there. */
const node = () => {
  const state = { deleted: false };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks") return answerChecks(request, () => true);
    if (path === `/v1/orgs/${ORG}`) {
      return state.deleted
        ? json(
            { type: "https://alloco.dev/problems/not-found", title: "Not found", status: 404 },
            404,
          )
        : json({
            cursor: "1:1",
            organisation: {
              id: ORG,
              name: "xpdustry",
              budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
              recipePolicy: { recipesOnly: false, allowedRecipeIds: null },
              portRanges: [],
              revision: 1,
              createdAt: "2026-12-01T00:00:00.000Z",
            },
          });
    }
    // Anything else fails, as a card that could not be read: only the page itself matters here.
    return json({ title: "Service unavailable", status: 503 }, 503);
  });
  return state;
};

describe("an organisation's page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("says the organisation is no longer available once someone else deletes it", async () => {
    // B7: a 404 on a read that had answered replaces the page rather than leaving it stale.
    setMobile(false);
    const wire = node();
    const client = createQueryClient({ retryDelay: 0 });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <OrgPage org={ORG} me={ADA} tab="budget" role={null} />
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
    await until(() => expect(document.body.textContent).toContain("xpdustry"));
    expect(document.body.textContent).not.toContain("no longer available");

    wire.deleted = true;
    await act(async () =>
      applyEvent(client, "resource.deleted", {
        id: "1:2",
        type: "resource.deleted",
        scope: "org",
        resourceId: ORG,
        at: "2026-12-15T00:00:00.000Z",
        revision: null,
        data: {},
      }),
    );
    await until(() =>
      expect(document.body.textContent).toContain("xpdustry is no longer available"),
    );
    await act(async () => root.unmount());
  });
});
