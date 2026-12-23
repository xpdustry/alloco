import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useCapability, type Capability } from "./capabilities.ts";
import type { Schemas } from "./client.ts";
import { keys } from "./keys.ts";
import { createQueryClient } from "./queryClient.ts";
import { cursorOf } from "./sync.ts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req_1" },
  });

const allow: Schemas["CapabilityDecision"] = {
  status: "allow",
  reason: null,
  missing: [],
  extendUrl: null,
};

/** Mounts one `useCapability` per check and reads back what each says now. */
const mount = async (checks: ReadonlyArray<Schemas["Check"]>) => {
  const seen: Array<Capability> = [];
  function Probe({ check, at }: { readonly check: Schemas["Check"]; readonly at: number }) {
    seen[at] = useCapability(check);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const client = createQueryClient({ retryDelay: 0 });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        {checks.map((check, at) => (
          <Probe key={check.action} check={check} at={at} />
        ))}
      </QueryClientProvider>,
    );
  });
  return { seen, client, unmount: () => act(async () => root.unmount()) };
};

const BUILDS: Schemas["Check"] = { action: "build.list", targets: { project: "prj_1" } };
const VOLUMES: Schemas["Check"] = {
  action: "config.read",
  targets: { scope: "project:prj_1" },
};

describe("useCapability", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks every check a screen makes in one tick in one request", async () => {
    const fetch = vi.fn((_request: Request) =>
      Promise.resolve(json(200, { cursor: "c1", decisions: [allow, allow] })),
    );
    vi.stubGlobal("fetch", fetch);
    const probe = await mount([BUILDS, VOLUMES]);
    await vi.waitFor(() =>
      expect(probe.seen.map((each) => each.state)).toEqual(["allowed", "allowed"]),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    const body: unknown = await fetch.mock.calls[0]?.[0].json();
    expect(body).toEqual({ checks: [BUILDS, VOLUMES] });
    await probe.unmount();
  });

  it("keeps the cursor a decision was made at, so an event after it asks again", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(json(200, { cursor: "b1:42", decisions: [allow] })),
    );
    const probe = await mount([BUILDS]);
    await vi.waitFor(() => expect(probe.seen[0]?.state).toBe("allowed"));
    const decision = probe.client.getQueryData([...keys.checks, BUILDS.action, BUILDS.targets]);
    expect(cursorOf(decision)).toBe("b1:42");
    await probe.unmount();
  });

  it("says a check that failed failed, not that it is still on its way, and retries it (P-05)", async () => {
    let answer = json(503, { type: "about:blank", title: "Checks unavailable", status: 503 });
    vi.stubGlobal("fetch", () => Promise.resolve(answer.clone()));
    const probe = await mount([BUILDS]);
    await vi.waitFor(() => expect(probe.seen[0]?.state).toBe("failed"));
    const failed = probe.seen[0];
    answer = json(200, { cursor: "c2", decisions: [allow] });
    await act(async () => {
      if (failed?.state === "failed") failed.retry();
    });
    await vi.waitFor(() => expect(probe.seen[0]?.state).toBe("allowed"));
    await probe.unmount();
  });

  it("fails the same way when the connection drops", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    const probe = await mount([BUILDS]);
    await vi.waitFor(() =>
      expect(probe.seen[0]).toMatchObject({ state: "failed", allowed: false }),
    );
    await probe.unmount();
  });
});
