import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { OperationDetail } from "./OperationDetail.tsx";

const OP = "opr_01m83gn9e8ef7bz15dxksj99sv";

const resolved: Schemas["OperationStep"] = {
  index: 0,
  tag: "lifecycle.unit.process",
  state: "done",
  attempts: 1,
  startedAt: "2026-12-10T02:00:00Z",
  finishedAt: "2026-12-10T02:00:01Z",
};

const operationOf = (overrides: Partial<Schemas["Operation"]> = {}): Schemas["Operation"] => ({
  id: OP,
  kind: "unit.create",
  actor: "person:per_01m83gn9e8ef7bz15dxksj99sv",
  state: "done",
  scope: "project:prj_01m83gn9e8ef7bz15dxksj99sv",
  error: null,
  problem: null,
  steps: [resolved],
  outputCursor: null,
  createdAt: "2026-12-10T02:00:00Z",
  finishedAt: "2026-12-10T02:00:01Z",
  ...overrides,
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const mount = async (
  operation: Schemas["Operation"],
  entries: ReadonlyArray<Schemas["OperationOutput"]> = [],
  timeline = false,
) => {
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/log")) {
      return json({ cursor: "c1", entries, outputCursor: operation.outputCursor });
    }
    return json({ cursor: "c1", operation });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <OperationDetail operation={operation.id} timeline={timeline} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await vi.waitFor(() => expect(host.textContent).toContain("Resolve the image"));
  });
  const buttons = () =>
    [...host.querySelectorAll("button")].map((button) => button.textContent?.trim() ?? "");
  return {
    host,
    buttons,
    unmount: () => act(async () => root.unmount()),
  };
};

describe("OperationDetail", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("hides the output toggle when no step produced output", async () => {
    const view = await mount(operationOf({ outputCursor: null }));
    expect(view.host.textContent).toContain("Finished");
    expect(view.buttons()).not.toContain("Show output");
    expect(view.buttons()).not.toContain("Hide output");
    await view.unmount();
  });

  it("keeps activity steps in order, labels failures and only times completed attempts", async () => {
    const view = await mount(
      operationOf({
        state: "failed",
        steps: [
          resolved,
          {
            ...resolved,
            index: 1,
            tag: "storage.volume.seed",
            state: "failed",
            attempts: 2,
            finishedAt: "2026-12-10T02:00:00.008Z",
          },
          {
            ...resolved,
            index: 2,
            tag: "lifecycle.unit.restart",
            state: "cancelled",
            startedAt: null,
            finishedAt: null,
          },
        ],
      }),
      [],
      true,
    );
    const rows = view.host.querySelectorAll('ol[aria-label="Operation steps"] > li');
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Resolve the image");
    expect(rows[0]?.textContent).not.toContain("Finished");
    expect(rows[0]?.querySelector("button")?.textContent).toBe("1 s");
    expect(rows[1]?.textContent).toContain("attempt 2");
    expect(rows[1]?.textContent).toContain("Failed");
    expect(rows[1]?.querySelector("button")?.textContent).toBe("8 ms");
    expect(rows[2]?.textContent).toContain("Cancelled");
    expect(rows[2]?.querySelector("button")).toBeNull();
    await view.unmount();
  });

  it("offers Show output when steps recorded output", async () => {
    const view = await mount(operationOf({ outputCursor: "0:1" }));
    expect(view.buttons()).toContain("Show output");
    await view.unmount();
  });

  it("auto-opens recorded output on a failed operation", async () => {
    const view = await mount(
      operationOf({ state: "failed", error: "Image pull failed", outputCursor: "0:1" }),
      [
        {
          step: 0,
          tag: "lifecycle.unit.process",
          attempts: 1,
          outcome: "exited",
          exitCode: 1,
          output: "manifest unknown",
        },
      ],
    );
    await act(async () => {
      await vi.waitFor(() => expect(view.host.textContent).toContain("manifest unknown"));
    });
    expect(view.buttons()).toContain("Hide output");
    await view.unmount();
  });
});
