/** The last update as an updater leaves it on disk, for tests of what reads it. */
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import * as Effect from "effect/Effect";

import * as UpdateRecord from "./UpdateRecord.ts";

const IMAGE = ImageId.make(`sha256:${"0".repeat(64)}`);

export const put = Effect.fn("TestUpdateRecord.put")(function* (
  dataDir: string,
  stage: UpdateRecord.Stage,
  change: Partial<Pick<UpdateRecord.Marker, "updateId" | "kind" | "failure" | "updatedAt">> & {
    readonly version?: string;
  } = {},
) {
  const { version = "1.0.0", ...rest } = change;
  const update = {
    updateId: "u-test",
    kind: "update",
    failure: null,
    updatedAt: 1,
    ...rest,
  } as const;
  if (stage === "running" || stage === "rolling_back") {
    return yield* UpdateRecord.writeMarker(dataDir, {
      ...update,
      release: "0.0.0",
      boots: stage === "running" ? "candidate" : "previous",
      oldId: ContainerId.make("node"),
      previousId: ContainerId.make("node-previous"),
      previousDigest: null,
      imageId: IMAGE,
      to: { version, digest: "sha256:1" },
      copies: null,
    });
  }
  yield* UpdateRecord.writeLast(dataDir, { ...update, stage, to: { version } });
  yield* UpdateRecord.removeMarker(dataDir);
});
