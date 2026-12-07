/**
 * `alloco recover doctor` with the engine's socket: a node container Docker would not bring back,
 * and a `docker logs` a full disk cut short, each named with what to type.
 */
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { FakeSelfContainersControl } from "#engine/FakeSelfContainers.ts";
import * as FakeSelfContainers from "#engine/FakeSelfContainers.ts";
import { ImageId } from "#engine/SelfContainers.ts";
import * as HostLayer from "#host/Host.ts";
import * as LogFile from "#host/LogFile.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Doctor from "./Doctor.ts";
import { seeded } from "./TestRecovery.ts";

const platform = Layer.mergeAll(HostLayer.layer(), TestStore.platform);
const MINUTE = 60_000;
const at = Date.UTC(2026, 11, 4, 5, 0, 0);

/** An installed node named `edge`, its own log ending at `newest`, and Docker's at `docker`. */
const installed = Effect.fn("installed")(function* (options: {
  readonly policy: string;
  readonly newest: number;
  readonly docker: number | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const control = yield* FakeSelfContainersControl;
  const { dataDir, backupsDir } = yield* seeded;
  yield* fs.writeFileString(
    `${dataDir}/launch.json`,
    '{"name":"edge","env":{},"binds":[],"networkMode":"host"}',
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
  control.setLastLogAt("edge", options.docker);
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
  it.effect("names a node container Docker would leave down, and the command that fixes it", () =>
    Effect.gen(function* () {
      const dirs = yield* installed({ policy: "no", newest: at, docker: at });
      const report = yield* Doctor.examine(dirs);
      assert.deepStrictEqual(codes(report), ["node-restart-policy"]);
      assert.include(report.problems[0]?.what, "Container edge uses restart policy `no`");
      assert.strictEqual(report.problems[0]?.fix, "docker update --restart always edge");
      assert.deepInclude(report.node.container, { name: "edge", restartPolicy: "no" });
    }).pipe(Effect.scoped, Effect.provide([platform, FakeSelfContainers.layer])),
  );

  it.effect(
    "says where `docker logs` stops short of the node's own log, and where the rest is",
    () =>
      Effect.gen(function* () {
        const dirs = yield* installed({ policy: "always", newest: at, docker: at - 10 * MINUTE });
        const report = yield* Doctor.examine(dirs);
        assert.deepStrictEqual(codes(report), ["docker-log-cut-short"]);
        assert.include(
          report.problems[0]?.what,
          "`docker logs edge` stops at 2026-12-04T04:50:00.000Z. The node logged until 2026-12-04T05:00:00.000Z",
        );
        assert.include(report.problems[0]?.fix, "`alloco recover logs`");
        assert.include(
          report.problems[0]?.fix,
          `sudo truncate -s 0 "$(docker inspect --format '{{.LogPath}}' edge)"`,
        );
      }).pipe(Effect.scoped, Effect.provide([platform, FakeSelfContainers.layer])),
  );

  it.effect("finds nothing wrong with a node Docker restarts and reads to the end", () =>
    Effect.gen(function* () {
      const dirs = yield* installed({ policy: "always", newest: at, docker: at - 30_000 });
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
