import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeSelfContainers from "@alloco/runtime/engine/FakeSelfContainers.ts";
import { ImageId } from "@alloco/runtime/engine/SelfObjects.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BackupStore from "#backups/store/BackupStore.ts";
import { reserveOf } from "#storage/DiskRoom.ts";
import { WriteDb } from "#store/WriteDb.ts";

import type * as Manifest from "./Manifest.ts";
import * as NodeBuild from "./NodeBuild.ts";
import * as NodeSettings from "./NodeSettings.ts";
import * as SelfUpdate from "./SelfUpdate.ts";
import * as SystemLayer from "./SystemLayer.ts";
import * as TestUpdateRecord from "./TestUpdateRecord.ts";
import * as UpdateRecord from "./UpdateRecord.ts";

export interface Options extends SystemLayer.Options {
  readonly build?: NodeBuild.Options;
  readonly update?: SelfUpdate.Options;
  /** The release feed; by default it answers `RELEASE`. */
  readonly releases?: Layer.Layer<HttpClient.HttpClient>;
  /** Where backups are stored; by default one that cannot reach a bucket. */
  readonly store?: Layer.Layer<BackupStore.BackupStore>;
  /** What launch.json held when the node settings were first opened. */
  readonly settings?: NodeSettings.Options;
}

const noHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("unexpected HTTP call in TestSystem")),
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const answering = (body: string, init: ResponseInit) =>
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(body, { headers: { "content-type": "application/json" }, ...init }),
      ),
    ),
  );

/** Leaves `bytes` usable past the host's reserve on the 200 GiB filesystem holding `alloco.db`. */
export const leaveRoom = Effect.fn("TestSystem.leaveRoom")(function* (bytes: number) {
  const host = yield* FakeHostControl;
  const writeDb = yield* WriteDb;
  const total = 200 * 1024 ** 3;
  yield* host.setStorage(
    writeDb.filename.slice(0, writeDb.filename.lastIndexOf("/")),
    Option.some({
      availableBytes: reserveOf(total) + bytes,
      totalBytes: total,
      blockBytes: 4096,
      availableFiles: 10_000,
      totalFiles: 13_000_000,
    }),
  );
});

/** A release feed answering every request with `body` (by default a 200 JSON answer). */
export const feed = (body: string, init: ResponseInit = {}) =>
  Layer.succeed(HttpClient.HttpClient, answering(body, init));

/** A release feed answering every request with `manifest`, as JSON. */
export const releaseFeed = (manifest: unknown) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(Effect.orDie(encodeJson(manifest)), (body) => answering(body, {})),
  );

/** A future release, every image pinned. */
export const RELEASE = {
  version: "9999.1.0",
  images: {
    alloco: `ghcr.io/xpdustry/alloco@sha256:${"a".repeat(64)}`,
    gateway: `ghcr.io/xpdustry/alloco-gateway@sha256:${"b".repeat(64)}`,
    builder: `moby/buildkit@sha256:${"c".repeat(64)}`,
  },
} satisfies Manifest.Manifest;

/** Also exposes `FakeSelfContainersControl`, where the updater would start. */
export const layer = (options: Options = {}) =>
  Layer.mergeAll(
    SystemLayer.layer(options).pipe(
      Layer.provide(options.store ?? BackupStore.layer.pipe(Layer.provide(noHttp))),
    ),
    SelfUpdate.layer(options.update).pipe(Layer.provide(options.releases ?? releaseFeed(RELEASE))),
  ).pipe(
    Layer.provideMerge(
      options.settings === undefined ? NodeSettings.defaults : NodeSettings.layer(options.settings),
    ),
    Layer.provideMerge(FakeSelfContainers.layer),
    Layer.provideMerge(NodeBuild.layer(options.build)),
  );

export const keptLog = (dataDir: string, lines: ReadonlyArray<string>) =>
  Effect.sync(() => {
    const dir = `${dataDir}/${LogFile.DIRECTORY}`;
    const writer = LogFile.writer(dir);
    for (const line of lines) writer.write(line, 0);
    return dir;
  });

const SAME_IMAGE = ImageId.make(`sha256:${"0".repeat(64)}`);

/** `dataDir`'s `update.json`: an update or restart at `stage`, or, given `"unreadable"`, garbage. */
export const recordUpdate = Effect.fn("TestSystem.recordUpdate")(function* (
  dataDir: string,
  at: UpdateRecord.Stage | "unreadable",
  kind: "update" | "restart" = "update",
) {
  const host = yield* FakeHostControl;
  const files = yield* Host;
  yield* host.addDirectory(dataDir);
  if (at === "unreadable") {
    return yield* host.addFile(`${dataDir}/update.json`, new TextEncoder().encode("{"));
  }
  yield* TestUpdateRecord.write(dataDir, {
    updateId: "u-test",
    kind,
    stage: at,
    from: {
      containerId: ContainerId.make("node"),
      name: "alloco",
      image: "ghcr.io/xpdustry/alloco:1",
      imageId: SAME_IMAGE,
      digest: null,
    },
    to: { image: "ghcr.io/xpdustry/alloco:1", version: "1.0.0", digest: "sha256:1" },
    imageId: SAME_IMAGE,
    settingsFile: "/data/launch.json",
    backup: { database: "0", settings: "0" },
    failure: null,
    startedAt: 1,
    updatedAt: 1,
  }).pipe(Effect.provideService(Host, files));
});
