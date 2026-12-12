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

const output: Schemas["OperationOutput"] = {
  step: 0,
  tag: resolved.tag,
  attempts: 1,
  outcome: "exited",
  exitCode: 0,
  output: "image ready",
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
  const logReads = vi.fn();
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/log")) {
      logReads();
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

  return {
    host,
    logReads,
    logButton: () => host.querySelector<HTMLButtonElement>('button[aria-label^="View log for"]'),
    unmount: () => act(async () => root.unmount()),
  };
};

describe("OperationDetail", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows no log control for a silent step even with an operation cursor", async () => {
    const view = await mount(
      operationOf({ outputCursor: "0:1", steps: [{ ...resolved, hasLogs: false }] }),
    );
    expect(view.host.textContent).toContain("Finished");
    expect(view.logButton()).toBeNull();
    expect(view.logReads).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("keeps activity steps in order, labels failures and only times completed attempts", async () => {
    const view = await mount(
      operationOf({
        state: "failed",
        error: "No space left on the volume",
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
    expect(view.host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(rows[1]?.querySelector('[role="alert"]')?.textContent).toBe(
      "No space left on the volume",
    );
    expect(rows[1]?.querySelector("button")?.textContent).toBe("8 ms");
    expect(rows[2]?.textContent).toContain("Cancelled");
    expect(rows[2]?.querySelector("button")).toBeNull();
    await view.unmount();
  });

  it("loads only on demand and keeps a successful step's log with its own attempt", async () => {
    const view = await mount(
      operationOf({
        outputCursor: "1:1",
        steps: [
          { ...resolved, hasLogs: true },
          { ...resolved, index: 1, tag: "lifecycle.unit.restart", hasLogs: true },
        ],
      }),
      [output, { ...output, step: 1, tag: "lifecycle.unit.restart", output: "another step" }],
      true,
    );
    expect(view.logReads).not.toHaveBeenCalled();
    const button = view.logButton();
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button?.click());
    await act(async () => {
      await vi.waitFor(() => expect(view.host.textContent).toContain("image ready"));
    });
    expect(view.logReads).toHaveBeenCalledTimes(1);
    expect(view.host.textContent).not.toContain("another step");
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => button?.click());
    expect(view.host.textContent).not.toContain("image ready");
    await view.unmount();
  });

  it("explains a failure without opening its log", async () => {
    const view = await mount(
      operationOf({
        state: "failed",
        error: "Image pull failed",
        outputCursor: "0:2",
        steps: [{ ...resolved, state: "failed", attempts: 2, hasLogs: true }],
      }),
      [
        {
          ...output,
          attempts: 2,
          outcome: "timed_out",
          exitCode: null,
          output: "registry timeout",
        },
      ],
    );
    const message = view.host.querySelector('li [role="alert"]');
    expect(message?.textContent).toBe("Image pull failed");
    expect(view.logButton()?.textContent).toContain("View log");
    expect(view.logReads).not.toHaveBeenCalled();
    await act(async () => view.logButton()?.click());
    await act(async () => {
      await vi.waitFor(() => expect(view.host.textContent).toContain("registry timeout"));
    });
    expect(view.host.textContent).toContain("Timed out");
    expect(view.host.querySelector('li [role="alert"]')).toBe(message);
    await view.unmount();
  });

  it("explains a single step needing attention and keeps recovery actions available", async () => {
    const view = await mount(
      operationOf({
        state: "needs_attention",
        error: "Could not finish the install",
        steps: [{ ...resolved, state: "needs_attention", finishedAt: null }],
      }),
      [],
      true,
    );
    expect(view.host.querySelector('li [role="alert"]')?.textContent).toBe(
      "Could not finish the install",
    );
    expect(view.host.textContent).toContain("Retry");
    expect(view.host.textContent).toContain("Abandon");
    await view.unmount();
  });

  it.each([
    ["no failed step", "failed", ["done"]],
    ["two failed steps", "failed", ["failed", "failed"]],
    ["cleanup after a step failure", "needs_attention", ["failed", "cancelled"]],
  ] as const)("keeps the operation banner for %s", async (_, state, states) => {
    const view = await mount(
      operationOf({
        state,
        error: "Operation interrupted",
        steps: states.map((stepState, index) => ({ ...resolved, index, state: stepState })),
      }),
      [],
      true,
    );
    expect(view.host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(view.host.querySelector('[role="alert"]')?.textContent).toBe("Operation interrupted");
    expect(view.host.querySelector('li [role="alert"]')).toBeNull();
    await view.unmount();
  });

  it("does not show another attempt's output after a retry", async () => {
    const view = await mount(
      operationOf({
        outputCursor: "0:2",
        steps: [{ ...resolved, hasLogs: true, attempts: 2 }],
      }),
      [output],
    );
    await act(async () => view.logButton()?.click());
    await act(async () => {
      await vi.waitFor(() => expect(view.host.textContent).toContain("no longer available"));
    });
    expect(view.host.textContent).not.toContain("image ready");
    await view.unmount();
  });
});
