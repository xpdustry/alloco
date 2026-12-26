import { FakeSelfContainersControl } from "@alloco/runtime/engine/FakeSelfContainers.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import * as HostLayer from "@alloco/runtime/host/Host.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TestStore from "#store/TestStore.ts";

import * as Doctor from "./Doctor.ts";
import { seeded } from "./TestRecovery.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);
const at = Date.UTC(2026, 11, 4, 5, 0, 0);

/** An installed node named `edge`, its own log ending at `newest`. */
const installed = Effect.fn("installed")(function* (options: {
  readonly policy: "always" | "no";
  readonly newest: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const control = yield* FakeSelfContainersControl;
  const { dataDir, backupsDir } = yield* seeded;
  yield* fs.writeFileString(
    `${dataDir}/launch.json`,
    '{"name":"edge","env":{},"mounts":[],"logDir":"/srv/alloco/logs/node"}',
  );
  const image = ImageId.make(`sha256:${"1".repeat(64)}`);
  control.addImage("alloco:1", { id: image, repoDigests: [] });
  control.seed({
    id: "edge-1",
    name: "edge",
    image: "alloco:1",
    imageId: image,
    env: {},
    running: true,
    restartPolicy: options.policy,
    labels: {},
  });
  const log = LogFile.writer(`${dataDir}/${LogFile.DIRECTORY}`);
  for (const when of [options.newest - 30_000, options.newest]) {
    log.write(
      `{"message":"http.request","level":"INFO","timestamp":"${DateTime.formatIso(DateTime.makeUnsafe(when))}"}`,
      when,
    );
  }
  return { dataDir, backupsDir };
});

const codes = (report: Doctor.Report) => report.problems.map((problem) => problem.code);

describe("recover doctor, with the engine's socket", () => {
  it.effect(
    "names a node container that containerd would leave down, and the command that fixes it",
    () =>
      Effect.gen(function* () {
        const dirs = yield* installed({ policy: "no", newest: at });
        const report = yield* Doctor.examine(dirs);
        assert.deepStrictEqual(codes(report), ["node-restart-policy"]);
        assert.include(report.problems[0]?.what, "Container edge uses restart policy no");
        assert.match(report.problems[0]?.fix ?? "", /^\/\S+\/bin\/alloco node start edge$/u);
        assert.deepInclude(report.node.container, { name: "edge", restartPolicy: "no" });
      }).pipe(Effect.scoped, Effect.provide([platform, FakeSelfContainers.layer])),
  );

  it.effect("finds nothing wrong with a node that containerd restarts", () =>
    Effect.gen(function* () {
      const dirs = yield* installed({ policy: "always", newest: at });
      const report = yield* Doctor.examine(dirs);
      assert.deepStrictEqual(report.problems, []);
      assert.strictEqual(report.node.log.newestAt, at);
    }).pipe(Effect.scoped, Effect.provide([platform, FakeSelfContainers.layer])),
  );

  it.effect("checks no container without the socket", () =>
    Effect.gen(function* () {
      const { dataDir, backupsDir } = yield* seeded;
      const report = yield* Doctor.examine({ dataDir, backupsDir });
      assert.isNull(report.node.container);
      assert.deepStrictEqual(report.problems, []);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
