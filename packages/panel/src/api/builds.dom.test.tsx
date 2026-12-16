import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, press, until } from "../test/dom.ts";
import { buildQuery, useCancelBuild } from "./builds.ts";
import { createQueryClient } from "./queryClient.ts";

const PROJECT = "prj_01m83gn9e8ef7bz15dxksj99sv";
const BUILD = "bld_01m83gn9e8ef7bz15dxksj99sv";

function Cancel() {
  useQuery(buildQuery(BUILD));
  const cancel = useCancelBuild(PROJECT);
  return (
    <button type="button" onClick={() => cancel.mutate(BUILD)}>
      Cancel
    </button>
  );
}

describe("useCancelBuild", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("rereads the build it cancelled, not only the lists", async () => {
    const reads: Array<string> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "GET") reads.push(path);
      return json(
        request.method === "POST"
          ? { id: BUILD, state: "cancelled" }
          : { cursor: "c1", build: { id: BUILD, state: "running" } },
      );
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
          <Cancel />
        </QueryClientProvider>,
      );
    });
    await until(() => expect(reads).toEqual([`/v1/builds/${BUILD}`]));
    await press(host.querySelector("button"));
    await until(() => expect(reads).toEqual([`/v1/builds/${BUILD}`, `/v1/builds/${BUILD}`]));
    await act(async () => root.unmount());
  });
});
