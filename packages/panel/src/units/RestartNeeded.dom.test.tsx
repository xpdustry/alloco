import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { RestartBadge, RestartNotes } from "./RestartNeeded.tsx";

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

describe("RestartBadge", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("stays away when nothing waits for a restart", async () => {
    const view = await render(<RestartBadge unit={unitWith({})} />);
    expect(view.host.textContent).toBe("");
    await view.unmount();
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
    expect(note?.textContent).toBe(
      "The new memory limit is live. Temporary storage in /tmp keeps its 512 MiB cap until the next restart, which grows it to 1 GiB.",
    );
    expect(view.host.querySelector('[role="alert"]')).toBeNull();
    await view.unmount();
  });
});
