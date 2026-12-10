import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Schemas } from "../api/client.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { RenameServerDialog } from "./RenameServerDialog.tsx";

const unit = (name: string, revision: number): Schemas["Unit"] => ({
  id: "unt_1",
  projectId: "prj_1",
  name,
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  cpuPins: null,
  wantedState: "running",
  observedState: "running",
  runtime: {
    cause: null,
    haltedReason: null,
    runId: null,
    observedAt: null,
    startedAt: null,
    ready: false,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: {
    process: null,
    pinnedRecipeRevisionId: null,
    mounts: [],
    pendingRestart: false,
    pendingRestartReasons: [],
    restartNotes: [],
  },
  startsAfter: [],
  revision,
  createdAt: "2026-11-23T00:00:00Z",
});

const typed = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("RenameServerDialog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("names the revision it opened at, however often the stream refreshes the server", async () => {
    const sent: Array<unknown> = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      sent.push(await request.json());
      return new Response("{}", { status: 409, headers: { "content-type": "application/json" } });
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const client = createQueryClient({ retryDelay: 0 });
    const render = (shown: Schemas["Unit"]) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <RenameServerDialog unit={shown} onClose={() => undefined} />
          </QueryClientProvider>,
        ),
      );
    await render(unit("paper", 3));
    // Someone else renamed it while the dialog was open; the stream shows the new revision.
    await render(unit("theirs", 4));
    const input = document.body.querySelector("input");
    const form = document.body.querySelector("form");
    if (input === null || form === null) throw new Error("the dialog has no name field");
    await act(async () => typed(input, "mine"));
    await act(async () => form.requestSubmit());
    expect(sent).toEqual([{ name: "mine", revision: 3 }]);
    await act(async () => root.unmount());
  });
});
