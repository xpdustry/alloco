import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { testUnit } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { imageActionKind } from "./ImageCard.tsx";
import { Maintenance } from "./Maintenance.tsx";

const PROCESS: Schemas["UnitProcess"] = {
  image: "postgres@sha256:1",
  buildId: null,
  imageDigest: "sha256:1",
  user: { uid: 999, gid: 999 },
  runsAs: { uid: 999, gid: 999 },
  entrypoint: null,
  cmd: null,
  workingDir: null,
  console: false,
  stopGraceSeconds: null,
  tmpfs: [],
  capAdd: [],
  shmSizeBytes: null,
  readiness: { type: "tcp", port: 5432 },
};

const fromRecipe = testUnit({
  name: "db",
  kind: "app",
  recipeId: "rcp_db",
  config: { process: PROCESS },
});
const own = testUnit({ name: "web", kind: "app", recipeId: null, config: { process: PROCESS } });

const buttonsOf = async (unit: Schemas["Unit"]) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={createQueryClient({ retryDelay: 0 })}>
        <TooltipProvider>
          <Maintenance org="org_1" unit={unit} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  const labels = [...host.querySelectorAll("button")].map((button) => button.textContent);
  await act(async () => root.unmount());
  return labels;
};

describe("an app made from a recipe", () => {
  // Capability checks ask the node; none answers here.
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("updates through its recipe, where an app of its own redeploys", () => {
    expect(imageActionKind(fromRecipe)).toBe("update");
    expect(imageActionKind(own)).toBe("redeploy");
  });

  it("offers its recipe's update and reinstall, which an app of its own has not", async () => {
    expect(await buttonsOf(fromRecipe)).toEqual(["Update", "Reinstall", "Delete server"]);
    expect(await buttonsOf(own)).toEqual(["Delete server"]);
  });
});
