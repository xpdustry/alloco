import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createQueryClient } from "../api/queryClient.ts";
import { testUnit } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { SetupRetry } from "./Overview.tsx";

const retryOf = async (unit: ReturnType<typeof testUnit>) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <SetupRetry unit={unit} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const label = host.querySelector("button")?.textContent;
  await act(async () => root.unmount());
  return label;
};

describe("SetupRetry", () => {
  // Capability checks ask the node; none answers here.
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("retries a recipe's install, an app made from one included, and any other server's start", async () => {
    expect(await retryOf(testUnit({ name: "db", kind: "app", recipeId: "rcp_1" }))).toBe("Install");
    expect(await retryOf(testUnit({ name: "mc", kind: "game", recipeId: "rcp_2" }))).toBe(
      "Install",
    );
    expect(await retryOf(testUnit({ name: "web", kind: "app", recipeId: null }))).toBe("Start");
  });
});
