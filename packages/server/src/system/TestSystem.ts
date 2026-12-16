import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BackupStore from "#backup-store/BackupStore.ts";
import * as FakeSelfContainers from "#engine/FakeSelfContainers.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as LogFile from "#host/LogFile.ts";
import { reserveOf } from "#storage/DiskRoom.ts";
import { WriteDb } from "#store/WriteDb.ts";

import type * as Manifest from "./Manifest.ts";
import * as NodeBuild from "./NodeBuild.ts";
import * as NodeSettings from "./NodeSettings.ts";
import * as SelfUpdate from "./SelfUpdate.ts";
import * as SystemLayer from "./SystemLayer.ts";

export interface Options extends SystemLayer.Options {
  readonly build?: NodeBuild.Options;
  readonly update?: SelfUpdate.Options;
  /** The release feed; by default it answers `RELEASE`. */
  readonly releases?: Layer.Layer<HttpClient.HttpClient>;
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

/** A release one major version ahead of anything this repository ships, every image pinned. */
export const RELEASE = {
  version: "999.0.0",
  images: {
    alloco: `ghcr.io/xpdustry/alloco@sha256:${"a".repeat(64)}`,
    gateway: `ghcr.io/xpdustry/alloco-gateway@sha256:${"b".repeat(64)}`,
    builder: `moby/buildkit@sha256:${"c".repeat(64)}`,
  },
} satisfies Manifest.Manifest;

/** Also exposes `FakeSelfContainersControl`, the node's own Docker the updater would start in. */
export const layer = (options: Options = {}) =>
  Layer.mergeAll(
    SystemLayer.layer(options).pipe(Layer.provide(BackupStore.layer.pipe(Layer.provide(noHttp)))),
    SelfUpdate.layer(options.update).pipe(Layer.provide(options.releases ?? releaseFeed(RELEASE))),
    options.settings === undefined ? NodeSettings.defaults : NodeSettings.layer(options.settings),
  ).pipe(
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
