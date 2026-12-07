import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { Label, type Labels } from "./Labels.ts";
import { ContainerId, type ContainerSummary } from "./Objects.ts";
import { nameHolder } from "./UnitContainer.ts";

const UNIT = "unt_01hzzzzzzzzzzzzzzzzzzzzzzz";

const container = (id: string, name: string, labels: Labels): ContainerSummary => ({
  id: ContainerId.make(id),
  name,
  image: "paper",
  state: "running",
  labels,
});

const server = { [Label.unit]: UNIT, [Label.kind]: "server" };

describe("engine/UnitContainer", () => {
  it("names the container that holds the unit's server name, whatever its id", () => {
    const found = [
      container("stray", "alloco.test.other", server),
      container("recreated", `alloco.test.${UNIT}`, server),
    ];
    assert.deepStrictEqual(
      Option.map(nameHolder("test", UNIT, found), (holder) => holder.id),
      Option.some(ContainerId.make("recreated")),
    );
  });

  it("never takes another installation's, another kind's or another unit's container", () => {
    const name = `alloco.test.${UNIT}`;
    assert.isTrue(Option.isNone(nameHolder("other", UNIT, [container("a", name, server)])));
    assert.isTrue(
      Option.isNone(
        nameHolder("test", UNIT, [container("b", name, { ...server, [Label.kind]: "helper" })]),
      ),
    );
    assert.isTrue(
      Option.isNone(
        nameHolder("test", UNIT, [container("c", name, { ...server, [Label.unit]: "unt_x" })]),
      ),
    );
    assert.isTrue(Option.isNone(nameHolder("test", UNIT, [])));
  });
});
