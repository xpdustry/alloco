import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { answerChecks, json, until } from "../test/dom.ts";
import { testUnit } from "../test/fixtures.ts";
import { TooltipProvider } from "../ui/shadcn/tooltip.tsx";
import { ImageCard } from "./ImageCard.tsx";

const ORG = "org_01m83gn9e8ef7bz15dxksj99sv";
const OLD = "bld_01m83gn9e8ef7bz15dxksj99sv";
const DIGEST = "sha256:" + "0".repeat(64);

const built: Schemas["Build"] = {
  id: OLD,
  projectId: "prj_1",
  repository: "https://github.com/acme/app",
  ref: "v1.0",
  context: ".",
  dockerfile: "Dockerfile",
  integrationId: null,
  args: {},
  commit: "a".repeat(40),
  imageId: DIGEST,
  imageBytes: 1024,
  imageAvailable: true,
  state: "succeeded",
  error: null,
  operationId: "op_01m83gn9e8ef7bz15dxksj99sv",
  actor: "system",
  createdAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:01:00.000Z",
};

const unit = testUnit({
  name: "web",
  kind: "app",
  config: {
    process: {
      image: `alloco.local/build:${OLD}`,
      buildId: OLD,
      imageDigest: DIGEST,
      user: null,
      runsAs: { uid: 1000, gid: 1000 },
      entrypoint: null,
      cmd: null,
      workingDir: null,
      console: false,
      stopGraceSeconds: null,
      tmpfs: [],
      capAdd: [],
      shmSizeBytes: null,
      readiness: { type: "running" },
    },
  },
});

/** A node whose newest builds page holds only builds made since; `may.list` grants `build.list`. */
const mount = async (may: { list: boolean }) => {
  const reads: Array<string> = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/checks")
      return answerChecks(request, (check) => check.action !== "build.list" || may.list);
    if (path === `/v1/builds/${OLD}`) {
      reads.push(path);
      return json({ cursor: "c1", build: built });
    }
    if (path === "/v1/projects/prj_1/builds")
      return json({ cursor: "c1", builds: [], nextBefore: "bld_01m83gn9e8ef7bz15dxksj99sw" });
    return json({ title: "Not found", status: 404 }, 404);
  });
  const client = createQueryClient({ retryDelay: 0 });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ImageCard org={ORG} unit={unit} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return { host, client, reads, unmount: () => act(async () => root.unmount()) };
};

const SOURCE = "https://github.com/acme/app@v1.0";

describe("ImageCard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("names the build a server runs, however many builds came after it", async () => {
    const card = await mount({ list: true });
    await until(() => expect(card.host.textContent).toContain(SOURCE));
    await card.unmount();
  });

  it("neither reads nor shows the build to someone who may not list builds", async () => {
    const card = await mount({ list: false });
    await until(() => expect(card.host.textContent).toContain(`alloco.local/build:${OLD}`));
    expect(card.host.textContent).not.toContain(SOURCE);
    expect(card.reads).toEqual([]);
    await card.unmount();
  });

  it("stops showing the build once listing builds is taken away", async () => {
    const may = { list: true };
    const card = await mount(may);
    await until(() => expect(card.host.textContent).toContain(SOURCE));
    may.list = false;
    await act(() => card.client.invalidateQueries({ queryKey: keys.checks }));
    await until(() => expect(card.host.textContent).not.toContain(SOURCE));
    expect(card.host.textContent).toContain(`alloco.local/build:${OLD}`);
    await card.unmount();
  });
});
