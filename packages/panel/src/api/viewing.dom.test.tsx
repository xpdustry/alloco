import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MeContext } from "../navigation/me.ts";
import { ViewingBanner } from "../navigation/ViewingBanner.tsx";
import { json, press, rooted, unmountRoots, until } from "../test/dom.ts";
import { ADA, PHINNER } from "../test/fixtures.ts";
import { meQuery, untilViewEnds } from "./auth.ts";
import { api, type Schemas } from "./client.ts";
import { keys } from "./keys.ts";
import { createQueryClient } from "./queryClient.ts";
import { heldBack, READ_ONLY, showAs } from "./viewing.ts";

type Me = Schemas["Me"];

const AS_ADA: Me = {
  ...ADA,
  viewing: { by: PHINNER.person, until: "2026-12-17T14:32:00.000Z" },
};

const asked = (method: string, path: string) => heldBack({ method, url: `http://node${path}` });

afterEach(async () => {
  await unmountRoots();
  showAs(null);
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("a tab that shows a view", () => {
  it("holds back every change, whatever the session is by now, and lets reads and the exit out", async () => {
    const sent = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", sent);
    showAs(AS_ADA);
    const { error, response } = await api.POST("/v1/units/{unitId}/actions/stop", {
      params: { path: { unitId: "unt_1" } },
    });
    expect(response.status).toBe(403);
    expect(error).toMatchObject({ detail: READ_ONLY });
    expect(sent).not.toHaveBeenCalled();
    for (const [method, path] of [
      ["GET", "/v1/orgs"],
      ["POST", "/v1/checks"],
      ["POST", "/v1/units/unt_1/managed-files/preview"],
      ["DELETE", "/v1/me/view"],
      ["POST", "/v1/auth/logout"],
    ] as const) {
      expect(asked(method, path), `${method} ${path}`).toBeNull();
    }
    expect(asked("DELETE", "/v1/me/sessions/ses_1")?.status).toBe(403);
    showAs(PHINNER);
    expect(asked("POST", "/v1/units/unt_1/actions/stop")).toBeNull();
  });

  it("keeps nothing read as the person before, once who it shows changes", async () => {
    const client = createQueryClient({ retryDelay: 0 });
    let me: Me = PHINNER;
    vi.stubGlobal("fetch", async () => json(me));
    await client.fetchQuery(meQuery);
    client.setQueryData(keys.sessions, "phinner's");
    client.setQueryData(["orgs"], "phinner's");
    await client.fetchQuery({ ...meQuery, staleTime: 0 });
    expect(client.getQueryData(["orgs"]), "the same person keeps theirs").toBe("phinner's");

    me = AS_ADA;
    await client.fetchQuery({ ...meQuery, staleTime: 0 });
    expect(client.getQueryData(["orgs"])).toBeUndefined();
    expect(client.getQueryData(keys.sessions)).toBeUndefined();
    expect(asked("POST", "/v1/orgs")?.status).toBe(403);

    client.setQueryData(["orgs"], "ada's");
    me = PHINNER;
    await client.fetchQuery({ ...meQuery, staleTime: 0 });
    expect(client.getQueryData(["orgs"])).toBeUndefined();
    expect(asked("POST", "/v1/orgs")).toBeNull();
  });

  it("keeps nothing for whoever signs in next, once another tab signed out", async () => {
    const client = createQueryClient({ retryDelay: 0 });
    let me: Me | null = PHINNER;
    vi.stubGlobal("fetch", async () =>
      me === null ? json({ title: "Unauthenticated", status: 401 }, 401) : json(me),
    );
    await client.fetchQuery(meQuery);
    client.setQueryData(["orgs"], "phinner's");
    me = null;
    expect(await client.fetchQuery({ ...meQuery, staleTime: 0 })).toBeNull();
    expect(client.getQueryData(["orgs"])).toBeUndefined();
  });

  it("asks again as the view runs out, and keeps asking if the node's clock is behind", () => {
    vi.useFakeTimers({ now: new Date("2026-12-17T14:00:00.000Z") });
    try {
      expect(untilViewEnds(AS_ADA)).toBe(32 * 60_000);
      vi.setSystemTime("2026-12-17T15:00:00.000Z");
      expect(untilViewEnds(AS_ADA)).toBe(15_000);
      expect(untilViewEnds(PHINNER)).toBe(false);
      expect(untilViewEnds(null)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says whose eyes these are above the page, until Exit gives the session back", async () => {
    const client = createQueryClient({ retryDelay: 0 });
    let me: Me = AS_ADA;
    const calls: Array<string> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`);
      if (request.method === "DELETE") me = PHINNER;
      return request.method === "DELETE" ? new Response(null, { status: 204 }) : json(me);
    });
    function Page() {
      const { data } = useQuery(meQuery);
      return data ? (
        <MeContext value={data}>
          <ViewingBanner />
        </MeContext>
      ) : null;
    }
    const host = document.body.appendChild(document.createElement("div"));
    await act(async () =>
      rooted(host).render(
        <QueryClientProvider client={client}>
          <Page />
        </QueryClientProvider>,
      ),
    );
    await until(() => expect(host.textContent).toContain("Viewing as ada, read-only"));
    await press(host.querySelector("button"));
    await until(() => expect(host.textContent).toBe(""));
    expect(calls).toContain("DELETE /v1/me/view");
  });
});
