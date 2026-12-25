import { FileMode } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as HostBinary from "./HostBinary.ts";

const LAUNCH = `{
  "name": "blue",
  "env": { "ALLOCO_PORT": "4190", "ALLOCO_ORIGINS": "https://a.example" },
  "mounts": [],
  "logDir": "/logs"
}`;

const settings = Config.all({
  container: Config.String("ALLOCO_CONTAINER").pipe(Config.withDefault("")),
  dataDir: Config.String("ALLOCO_DATA_DIR").pipe(Config.withDefault("")),
  origins: Config.String("ALLOCO_ORIGINS").pipe(Config.withDefault("")),
  port: Config.String("ALLOCO_PORT").pipe(Config.withDefault("")),
  root: Config.String("ALLOCO_ROOT").pipe(Config.withDefault("")),
});
const NONE = { container: "", dataDir: "", origins: "", port: "", root: "" };

const settingsOf = Effect.fn("settingsOf")(function* (binary: string) {
  const provider = yield* HostBinary.settingsFor(binary);
  return yield* Effect.provideService(settings, ConfigProvider.ConfigProvider, provider);
});

const installed = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-binary-" });
  yield* fs.makeDirectory(`${root}/engine`);
  yield* fs.makeDirectory(`${root}/data`);
  yield* fs.writeFileString(`${root}/data/launch.json`, LAUNCH);
  return root;
});

it.effect("takes the settings of the node it is beside, and a standalone alloco has none", () =>
  Effect.gen(function* () {
    const root = yield* installed;
    const own = yield* settingsOf(`${root}/bin/alloco`);
    assert.deepStrictEqual(own, {
      container: "blue",
      dataDir: `${root}/data`,
      origins: "",
      port: "4190",
      root,
    });
    const standalone = yield* settingsOf(`${root}/data/bin/alloco`);
    assert.deepStrictEqual(standalone, NONE);
    assert.isUndefined(HostBinary.nodeRootOf(`${root}/bin/other`));
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

it.effect(
  "knows its node for a user who may not read its settings",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* installed;
      yield* fs.chmod(`${root}/data`, FileMode.of({ owner: {} }));
      const own = yield* settingsOf(`${root}/bin/alloco`);
      yield* fs.chmod(`${root}/data`, FileMode.of({ owner: { r: true, w: true, x: true } }));
      assert.deepStrictEqual(own, { ...NONE, dataDir: `${root}/data`, root });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  { tags: ["unprivileged"] },
);
