/** Which alloco may update a node, and what a node does whose own one may not. */
import { VERSION } from "@alloco/contract";
import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import {
  crashes,
  finishes,
  imageId,
  layer as world,
  restored,
  runOnce,
  swapped,
  TARGET,
  UPDATE_ID,
  UpdateWorld,
} from "./TestUpdater.ts";
import { Updater } from "./UpdaterMachine.ts";
import type { RunOptions, Target } from "./UpdateSteps.ts";

const MANIFEST = "/srv/manifest.json";
/** A release that does not trust the updater of the release the node runs. */
const FIX: Target = { ...TARGET, updater: { oldest: TARGET.version, format: Updater.version } };
/** What the command the node's own alloco shows runs. */
const BY_THE_FIX: Partial<RunOptions> = {
  target: FIX,
  version: TARGET.version,
  fromFormat: Updater.version,
};

/** What a run says that stopped by itself: what happened, what to do, and its command. */
const says = Effect.fn("says")(function* <A, E extends { readonly message: string }, R>(
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
) {
  const error = yield* Effect.flip(Effect.flatten(run));
  const [text = "", command] = error.message.split("\n\n  ");
  return { text, command };
});

const binaries = Effect.gen(function* () {
  const { dataDir } = yield* UpdateWorld;
  const fs = yield* FileSystem.FileSystem;
  const files = yield* fs.readDirectory(`${dataDir}/../bin`);
  return files.filter((file) => file !== "alloco.node").toSorted();
});

/** The node runs on, and no update is recorded. */
const untouched = Effect.gen(function* () {
  const { dataDir } = yield* UpdateWorld;
  const containers = yield* FakeSelfContainersControl;
  const fs = yield* FileSystem.FileSystem;
  assert.deepStrictEqual(containers.calls(), []);
  const isRecorded = yield* fs.exists(`${dataDir}/update.json`);
  assert.isFalse(isRecorded);
});

const binDir = Effect.map(UpdateWorld, ({ dataDir }) => dataDir.replace(/data$/u, "bin"));

describe("An updater and the release of the node", () => {
  it.effect.each(["2026.12.19", "2026.12.21"])(
    "%s leaves a node of another release to the alloco of that node",
    (version) =>
      Effect.gen(function* () {
        const { text, command } = yield* says(runOnce({ version, manifest: MANIFEST }));
        assert.include(text, `This node runs alloco ${VERSION}, and this updater is ${version}.`);
        const bin = yield* binDir;
        const own = `${bin}/alloco update run --container alloco --manifest ${MANIFEST}`;
        assert.strictEqual(command, own);
        yield* untouched;
      }).pipe(Effect.provide(world)),
  );

  it.effect("never goes to an older release", () =>
    Effect.gen(function* () {
      const target = { ...TARGET, version: `${VERSION}-dev` };
      const { text } = yield* says(runOnce({ target }));
      assert.include(text, `${VERSION}-dev is older than ${VERSION}, which this node runs.`);
      yield* untouched;
    }).pipe(Effect.provide(world)),
  );

  it.effect("goes on with the node's own alloco when it is killed as the update is accepted", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      node.script.dieAfterRecording = ({ stage }) => stage === "done";
      yield* crashes(runOnce());
      node.script.dieAfterRecording = undefined;
      const fs = yield* FileSystem.FileSystem;
      const bin = yield* binDir;
      const binary = yield* fs.readFileString(`${bin}/alloco`);
      assert.notStrictEqual(binary, TARGET.version);
      yield* finishes(runOnce({ target: undefined }), "done");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );
});

describe("A release that does not trust the updater of the node", () => {
  it.effect("updates the node with its own alloco, which the node's puts in place", () =>
    Effect.gen(function* () {
      const { text, command } = yield* says(runOnce({ target: FIX, manifest: MANIFEST }));
      assert.include(text, `alloco ${VERSION} cannot update this node to ${TARGET.version}.`);
      const bin = yield* binDir;
      const next = `${bin}/alloco.${TARGET.version}`;
      assert.strictEqual(
        command,
        `${next} update run --container alloco --manifest ${MANIFEST} --from-format ${Updater.version}`,
      );
      yield* untouched;
      const placed = yield* binaries;
      assert.deepStrictEqual(placed, ["alloco", `alloco.${TARGET.version}`]);
      yield* finishes(runOnce(BY_THE_FIX), "done");
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );

  it.effect.each([undefined, Updater.version + 1])(
    "does not update it for a node whose records have the format %s",
    (fromFormat) =>
      Effect.gen(function* () {
        const { text } = yield* says(runOnce({ ...BY_THE_FIX, fromFormat }));
        assert.include(text, "Only the node's own alloco updates it.");
        yield* untouched;
      }).pipe(Effect.provide(world)),
  );

  it.effect("sends the node to an earlier release first when its records have another format", () =>
    Effect.gen(function* () {
      const updater = { oldest: "2026.12.18", format: Updater.version + 1 };
      const { text, command } = yield* says(runOnce({ target: { ...TARGET, updater } }));
      assert.include(text, "Update to 2026.12.18 first");
      assert.include(command, "/releases/download/v2026.12.18/manifest.json");
      yield* untouched;
      const placed = yield* binaries;
      assert.deepStrictEqual(placed, ["alloco"]);
    }).pipe(Effect.provide(world)),
  );

  it.effect("rolls back to a node that reads the record, takes changes and updates again", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      yield* says(runOnce({ target: FIX }));
      node.script.newNode = "down";
      const record = yield* finishes(runOnce(BY_THE_FIX), "rolled_back");
      yield* restored(record);
      const isTaken = yield* node.takesChange;
      assert.isTrue(isTaken);
      node.script.newNode = "ready";
      yield* finishes(runOnce({ updateId: "upd-next" }), "done");
    }).pipe(Effect.provide(world)),
  );

  it.effect("finishes only by the alloco that began, whatever is put beside it meanwhile", () =>
    Effect.gen(function* () {
      const node = yield* UpdateWorld;
      const containers = yield* FakeSelfContainersControl;
      yield* says(runOnce({ target: FIX }));
      node.script.dieAfterRecording = ({ backup }) => backup !== null;
      yield* crashes(runOnce(BY_THE_FIX));
      node.script.dieAfterRecording = undefined;

      const id = imageId("e");
      const later: Target = {
        image: "ghcr.io/xpdustry/alloco@sha256:later",
        version: "2026.12.21",
        digest: "sha256:later",
        updater: { oldest: "2026.12.21", format: Updater.version },
      };
      containers.addImage(later.image, { id, repoDigests: [later.image] });
      const bin = yield* binDir;
      containers.addImageFile(id, "/usr/local/bin/alloco", `${bin}/alloco`);
      yield* says(runOnce({ target: later, updateId: "upd-later" }));

      const resume = `${bin}/alloco.${TARGET.version} update resume --data-dir ${node.dataDir}`;
      for (const version of [VERSION, later.version]) {
        const { text, command } = yield* says(runOnce({ target: undefined, version }));
        assert.include(text, `alloco ${TARGET.version} began this update`);
        assert.strictEqual(command, resume);
      }
      const record = yield* finishes(
        runOnce({ target: undefined, version: TARGET.version }),
        "done",
      );
      assert.strictEqual(record.updateId, UPDATE_ID);
      yield* swapped;
    }).pipe(Effect.provide(world)),
  );
});
