import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { ProblemError } from "../api/problem.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { VolumeUsage } from "./VolumeUsage.tsx";

const volume = { name: "world", capBytes: 1024 };
const usage: Schemas["VolumeUsage"] = {
  volumeId: "vol_world",
  bytesUsed: 256,
  capBytes: volume.capBytes,
  inodesUsed: 8,
  source: "walk",
};

const render = async (data: Schemas["VolumeUsage"], error: Error | null = null) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });
  const refetch = vi.fn(async () => undefined);
  const query = {
    data: { cursor: "c1", usage: data },
    isFetching: false,
    isError: error !== null,
    error,
    refetch,
  };
  await act(async () =>
    root.render(
      <TooltipProvider>
        <VolumeUsage volume={volume} query={query} />
      </TooltipProvider>,
    ),
  );
  return { host, refetch };
};

it("distinguishes free space, a full volume and usage over the limit", async () => {
  for (const [bytesUsed, label] of [
    [256, "768 B free"],
    [1024, "Full"],
    [1080, "56 B over limit"],
  ] as const) {
    const { host } = await render({ ...usage, bytesUsed });
    expect(host.textContent).toContain(label);
    const meter = host.querySelector('[role="meter"]');
    expect(meter?.getAttribute("aria-valuetext")).toContain(label);
    expect(meter?.getAttribute("aria-valuenow")).toBe(String(Math.min(bytesUsed, volume.capBytes)));
  }
});

it("shows a file limit instead of promising writable space when bytes are still available", async () => {
  const { host } = await render({ ...usage, inodesUsed: 1024 });
  expect(host.textContent).toContain("File limit reached");
  expect(host.textContent).not.toContain("free");
});

it("offers a retry instead of a live meter for a partial scan or failed refresh", async () => {
  const partial = await render({ ...usage, unmeasured: { reason: "time", path: "region" } });
  const failed = await render(usage, new Error("offline"));
  expect(partial.host.textContent).toContain("Treated as full");
  expect(failed.host.textContent).toContain("Last measured 256 B");
  for (const { host, refetch } of [partial, failed]) {
    expect(host.querySelector('[role="meter"]')).toBeNull();
    expect(host.textContent).not.toContain("free");
    await act(async () => host.querySelector("button")?.click());
    expect(refetch).toHaveBeenCalledOnce();
  }
});

it("hides the previous usage after access is refused", async () => {
  const { host } = await render(usage, new ProblemError({}, 403));
  expect(host.textContent).toContain("Usage unavailable");
  expect(host.textContent).not.toContain("256 B");
  expect(host.querySelector('[role="meter"]')).toBeNull();
});
