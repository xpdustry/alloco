/**
 * The node an update leaves behind restarts `always` on every path it finishes: host tooling that
 * set it to `no` meanwhile would otherwise leave the node down after the next crash or reboot.
 */
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import {
  DEADLINE_SECONDS,
  drive,
  POLL,
  TARGET,
  layer as world,
  UpdateWorld,
} from "./TestUpdater.ts";
import { FAILED_NAME } from "./UpdateParts.ts";
import * as Updater from "./Updater.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

const runOnce = Effect.gen(function* () {
  const { dataDir } = yield* UpdateWorld;
  return yield* drive(
    Updater.run({
      dataDir,
      updateId: "upd-policy",
      target: TARGET,
      settingsFile: `${dataDir}/launch.json`,
      deadlineSeconds: DEADLINE_SECONDS,
      settleSeconds: 3,
      container: "alloco",
      pollEvery: POLL,
      stopTimeoutSeconds: 5,
    }),
  );
});

const finishedAt = Effect.fn("finishedAt")(function* (stage: UpdateRecord.Stage) {
  const { dataDir } = yield* UpdateWorld;
  const exit = yield* runOnce;
  assert.isTrue(Exit.isSuccess(exit), `the run ended ${String(exit)}`);
  const record = yield* UpdateRecord.read(dataDir);
  assert.strictEqual(Option.getOrUndefined(record)?.stage, stage);
});

describe("the node an update leaves", () => {
  it.effect("restarts always once done, whatever set it to no meanwhile", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.policyOnStart = "no";
      yield* finishedAt("done");
      const containers = yield* FakeSelfContainersControl;
      assert.strictEqual(containers.byName("alloco")?.restartPolicy, "always");
    }).pipe(Effect.provide(world)),
  );

  it.effect("restarts always once rolled back, whatever set it to no meanwhile", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      node.script.policyOnStart = "no";
      yield* finishedAt("rolled_back");
      const containers = yield* FakeSelfContainersControl;
      const revived = containers.byName("alloco");
      assert.deepInclude(revived, { running: true, restartPolicy: "always" });
    }).pipe(Effect.provide(world)),
  );

  it.effect("restarts always once a crash-looping candidate is rolled back", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.newNode = "down";
      // The engine refuses to update a container between two of its policy's starts.
      node.script.crashLoop = true;
      yield* finishedAt("rolled_back");
      const containers = yield* FakeSelfContainersControl;
      assert.deepInclude(containers.byName("alloco"), { running: true, restartPolicy: "always" });
      assert.deepInclude(containers.byName(FAILED_NAME), { running: false, restartPolicy: "no" });
    }).pipe(Effect.provide(world)),
  );
});
