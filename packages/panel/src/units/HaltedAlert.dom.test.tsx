import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { keys } from "../api/keys.ts";
import { createQueryClient } from "../api/queryClient.ts";
import { HaltedAlert } from "./Overview.tsx";

const unit = (
  pins: ReadonlyArray<number>,
  state: Schemas["Unit"]["observedState"],
  haltedReason: Schemas["Unit"]["runtime"]["haltedReason"],
): Schemas["Unit"] => ({
  id: "unt_1",
  projectId: "prj_1",
  name: "paper",
  kind: "game",
  recipeId: null,
  bridgeIp: "10.42.1.2",
  limits: { cpuMillis: 1000, memoryMiB: 1024, pidsLimit: 512 },
  cpuPins: [...pins],
  wantedState: "running",
  observedState: state,
  runtime: {
    cause: "Pinned cores are no longer available, edit the pins. The node offers cores 0-1, not 2.",
    haltedReason,
    runId: null,
    observedAt: null,
    startedAt: null,
    ready: false,
    readyAt: null,
    readinessProbe: null,
  },
  setup: null,
  config: null,
  startsAfter: [],
  revision: 1,
  createdAt: "2026-11-23T00:00:00Z",
});

const render = async (shown: Schemas["Unit"], usable: ReadonlyArray<number>) => {
  const client = createQueryClient({ retryDelay: 0 });
  const allow = { status: "allow" };
  client.setQueryData([...keys.checks, "config.write", { scope: "unit:unt_1" }], allow);
  client.setQueryData([...keys.checks, "power.start", { unit: "unt_1" }], allow);
  client.setQueryData(keys.nodeCores, {
    count: usable.length,
    cores: usable.map((core) => ({ core, pinned: [], oversubscribed: false })),
  });
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () =>
    createRoot(host).render(
      <QueryClientProvider client={client}>
        <HaltedAlert org="org_1" unit={shown} />
      </QueryClientProvider>,
    ),
  );
  return host;
};

const buttons = (host: HTMLElement) =>
  [...host.querySelectorAll("button")].map((button) => button.textContent);

describe("HaltedAlert on pins the node lost", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names the gone core and offers only to edit the pins", async () => {
    const host = await render(unit([1, 2], "halted", "pins_unavailable"), [0, 1]);
    expect(host.textContent).toContain("Core 2 is gone from this node.");
    expect(buttons(host)).toEqual(["Edit pins"]);
  });

  it("offers to start once the node offers every pinned core again", async () => {
    const host = await render(unit([1, 2], "halted", "pins_unavailable"), [0, 1, 2]);
    expect(host.textContent).toContain("The node offers its cores again");
    expect(buttons(host)).toEqual(["Start", "Edit pins"]);
  });

  it("is gone once an edit of the pins stopped the server", async () => {
    const host = await render(unit([1], "stopped", null), [0, 1]);
    expect(host.textContent).toBe("");
  });
});
