import { ContainerId, type ContainerSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { strayServers } from "./OwnedObjects.ts";
import { stepsOf } from "./TestHealth.ts";

const container = (id: string, name: string): ContainerSummary => ({
  id: ContainerId.make(id),
  name,
  image: "paper",
  labels: { [Label.kind]: "server", [Label.unit]: "unt_k7m4t9", [Label.unitName]: "paper" },
  state: "running",
});

describe("copies of servers", () => {
  it("names the container to keep only when Alloco knows it", () => {
    const copy = container("9f3c1a77b2e4", "paper-copy");
    const server = container("5ab81e02c6d0", "paper.unt_k7m4t9");
    const known = strayServers(Option.some([{ copy, server }]));
    assert.include(
      stepsOf(known),
      "Stop and remove paper-copy (container 9f3c1a77b2e4) and keep container 5ab81e02c6d0, which is the server paper.",
    );
    const unknown = strayServers(Option.some([{ copy, server: null }]));
    assert.include(stepsOf(unknown), "unless it is the one you want to keep");
  });
});
