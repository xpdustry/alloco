import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { navigate } from "../navigation/router.ts";
import { portsQuery, unitQuery, useDeleteUnit } from "./catalog.ts";
import { applyEvent } from "./events.ts";
import { keys } from "./keys.ts";
import { domainsQuery } from "./network.ts";
import { createQueryClient } from "./queryClient.ts";

declare global {
  // React reads this global to know it runs under a test.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const UNIT = "unt_1";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/**
 * The node: every read it was sent, a delete answered when the test says so, and the server's
 * own read held while `holdingUnit` (its signal says whether the panel gave up on it).
 */
const node = () => {
  const reads: Array<string> = [];
  const aborted: Array<boolean> = [];
  const state = { holdingUnit: false, answerDelete: () => {}, deletes: 0 };
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "DELETE") {
      state.deletes += 1;
      return new Promise<Response>((resolve) => {
        state.answerDelete = () => resolve(new Response(null, { status: 204 }));
      });
    }
    reads.push(path);
    if (path.endsWith("/ports")) return json({ cursor: "1:1", ports: [] });
    if (path.endsWith("/domains")) return json({ cursor: "1:1", domains: [] });
    if (state.holdingUnit) {
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener("abort", () => {
          aborted.push(true);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    return json({ cursor: "1:1", unit: { id: UNIT, name: "paper" } });
  });
  return { reads, aborted, state };
};

/** The server's page as it stands while the person deletes it: its reads all still watched. */
const page = async () => {
  navigate(`/o/org_1/servers/${UNIT}/settings`);
  const client = createQueryClient({ retryDelay: 0 });
  const leave = vi.fn();
  const seen: { remove?: ReturnType<typeof useDeleteUnit> } = {};
  function Probe() {
    useQuery(unitQuery(UNIT));
    useQuery(portsQuery(UNIT));
    useQuery(domainsQuery(UNIT));
    seen.remove = useDeleteUnit(UNIT, leave);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  const remove = () => {
    if (seen.remove === undefined) throw new Error("not mounted");
    return seen.remove;
  };
  return { client, leave, remove, unmount: () => act(async () => root.unmount()) };
};

/** The stream says the server was deleted, as it does for whoever deleted it. */
const streamed = (client: ReturnType<typeof createQueryClient>) =>
  act(async () =>
    applyEvent(client, "resource.deleted", {
      id: "1:2",
      type: "resource.deleted",
      scope: "org",
      resourceId: UNIT,
      at: "2026-12-04T00:00:00.000Z",
      revision: null,
      data: {},
    }),
  );

/** Every read a refresh started has been sent and answered: nothing is fetching any more. */
const settle = (client: ReturnType<typeof createQueryClient>) =>
  vi.waitFor(() => expect(client.isFetching()).toBe(0));

describe("a resource this client deleted", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is never read again when the stream says so before the node answers the delete", async () => {
    const wire = node();
    const view = await page();
    await vi.waitFor(() => expect(wire.reads).toHaveLength(3));
    wire.reads.length = 0;
    await act(async () => view.remove().mutate());
    await vi.waitFor(() => expect(wire.state.deletes).toBe(1));
    await streamed(view.client);
    await act(async () => wire.state.answerDelete());
    await vi.waitFor(() => expect(view.leave).toHaveBeenCalledTimes(1));
    await settle(view.client);
    expect(wire.reads).toEqual([]);
    await view.unmount();
  });

  it("is never read again when the stream says so after the node answered", async () => {
    const wire = node();
    const view = await page();
    await vi.waitFor(() => expect(wire.reads).toHaveLength(3));
    wire.reads.length = 0;
    await act(async () => view.remove().mutate());
    await vi.waitFor(() => expect(wire.state.deletes).toBe(1));
    await act(async () => wire.state.answerDelete());
    await vi.waitFor(() => expect(view.leave).toHaveBeenCalledTimes(1));
    await streamed(view.client);
    await settle(view.client);
    expect(wire.reads).toEqual([]);
    await view.unmount();
  });

  it("leaves the person where they went when they moved on before the node answered", async () => {
    // R3-08: an in-app Back while the delete was out, then its answer.
    const wire = node();
    const view = await page();
    await vi.waitFor(() => expect(wire.reads).toHaveLength(3));
    await act(async () => view.remove().mutate());
    await vi.waitFor(() => expect(wire.state.deletes).toBe(1));
    navigate("/o/org_1/projects");
    await act(async () => wire.state.answerDelete());
    await settle(view.client);
    expect(view.leave).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("stops a read of it still out when its delete is sent", async () => {
    const wire = node();
    const view = await page();
    await vi.waitFor(() => expect(wire.reads).toHaveLength(3));
    wire.state.holdingUnit = true;
    await act(async () => {
      void view.client.invalidateQueries({ queryKey: keys.unit(UNIT) });
    });
    await vi.waitFor(() => expect(wire.reads).toHaveLength(4));
    await act(async () => view.remove().mutate());
    await vi.waitFor(() => expect(wire.aborted).toEqual([true]));
    await view.unmount();
  });

  it("is read again as before when someone else deleted it", async () => {
    const wire = node();
    const view = await page();
    await vi.waitFor(() => expect(wire.reads).toHaveLength(3));
    wire.reads.length = 0;
    await streamed(view.client);
    await vi.waitFor(() => expect(wire.reads).toContain(`/v1/units/${UNIT}`));
    await view.unmount();
  });
});
