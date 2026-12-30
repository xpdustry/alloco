import { Ids, type Sources } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { baseImageOf, troubleOf } from "./unitSourceView.ts";

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 1, 12, minute));
const digest = `sha256:${"a".repeat(64)}`;

describe("troubleOf", () => {
  const current: Sources.UnitRelease = {
    image: "alloco.local/bld_3rjwbb",
    imageDigest: digest,
    buildId: Ids.BuildId.make("bld_3rjwbb"),
    ref: "main",
    commit: "c".repeat(40),
    deployedAt: at(0),
  };
  const failed: Sources.UnitDeploy = {
    operationId: Ids.OperationId.make("op_3rjwbb"),
    state: "failed",
    undo: false,
    upToDate: false,
    buildId: null,
    commit: null,
    error: "The build failed.",
    startedAt: at(10),
    finishedAt: at(12),
  };
  it("says what a failed deploy left on the server", () => {
    const before = troubleOf({ deploy: failed, current }, "web");
    assert.deepStrictEqual(before, {
      text: "The build failed.",
      after: "Nothing changed on web.",
    });
    const landed = troubleOf(
      { deploy: failed, current: { ...current, deployedAt: at(11) } },
      "web",
    );
    assert.strictEqual(landed?.after, "The new image is on web, but the restart did not finish.");
  });

  it("counts an image that landed in the same moment", () => {
    const together = { ...current, deployedAt: failed.startedAt };
    const { after } = troubleOf({ deploy: failed, current: together }, "web") ?? { after: null };
    assert.strictEqual(after, "The new image is on web, but the restart did not finish.");
  });

  it("forgets a failure once a later image is on the server", () => {
    const later = { ...current, deployedAt: at(20) };
    assert.isNull(troubleOf({ deploy: failed, current: later }, "web"));
  });
});

describe("baseImageOf", () => {
  it("names what the last stage starts from", () => {
    const stages = "FROM --platform=linux/amd64 node:24 AS build\nRUN make\nfrom nginx:1.29\n";
    assert.strictEqual(baseImageOf(stages), "nginx:1.29");
    assert.isNull(baseImageOf("# FROM nothing\n"));
  });
});
