import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { RestartAlert, RestartBadge, RestartNotes } from "./RestartNeeded.tsx";

type Config = NonNullable<Schemas["Unit"]["config"]>;

const unitWith = (config: Partial<Config>) => ({
  id: "unt_1",
  name: "website",
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [],
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
    ...config,
  },
});

const STAGED = unitWith({
  pendingRestart: true,
  pendingRestartReasons: ["variables", "limits_live_failed"],
});

const render = async (node: ReactNode) => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          cursor: "c1",
          decisions: [{ status: "allow", reason: null, missing: [], extendUrl: null }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>{node}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  return { host, unmount: () => act(async () => root.unmount()) };
};

describe("RestartAlert", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("counts the staged changes and names each kind as a chip", async () => {
    const view = await render(<RestartAlert unit={STAGED} />);
    expect(view.host.textContent).toContain("Restart to apply 2 changes");
    const chips = view.host.querySelectorAll('[aria-label="Changes to apply"] li');
    expect([...chips].map((chip) => chip.textContent)).toEqual(["Variables", "Resources"]);
    await act(async () => {
      await vi.waitFor(() => expect(view.host.textContent).toContain("Restart now"));
    });
    await view.unmount();
  });

  it("stays away when nothing waits for a restart", async () => {
    const view = await render(<RestartAlert unit={unitWith({})} />);
    expect(view.host.textContent).toBe("");
    await view.unmount();
  });
});

describe("RestartBadge", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("says why in a tooltip, never a native title", async () => {
    const view = await render(<RestartBadge unit={STAGED} />);
    expect(view.host.textContent).toBe("Restart needed");
    expect(view.host.querySelector("[title]")).toBeNull();
    await view.unmount();
  });
});

describe("RestartNotes", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows the /tmp size as a calm status, not an alert", async () => {
    const view = await render(
      <RestartNotes
        unit={unitWith({
          restartNotes: [
            { code: "tmp_size_stale", paths: ["/tmp"], sizeMiB: 512, nextSizeMiB: 1024 },
          ],
        })}
      />,
    );
    const note = view.host.querySelector('[role="status"]');
    expect(note?.textContent).toBe("/tmp stays at 512 MiB until next restart, then 1 GiB.");
    expect(view.host.querySelector('[role="alert"]')).toBeNull();
    await view.unmount();
  });
});
