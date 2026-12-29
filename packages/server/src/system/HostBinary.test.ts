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

/** `<root>/bin/alloco` of a node, as `place` leaves it. */
const installed = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-binary-" });
  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.makeDirectory(`${root}/data`);
  yield* fs.writeFileString(`${root}/data/launch.json`, LAUNCH);
  yield* fs.writeFileString(`${root}/bin/alloco`, "alloco");
  return root;
});
const ownOf = (root: string) => ({
  container: "blue",
  dataDir: `${root}/data`,
  origins: "",
  port: "4190",
  root,
});

it.effect("takes the settings of its node through a link, and a copy elsewhere has none", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* installed;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-home-" });
    yield* fs.makeDirectory(`${home}/bin`);
    yield* fs.symlink(`${root}/bin/alloco`, `${home}/link`);
    const own = yield* settingsOf(`${home}/link`);
    assert.deepStrictEqual(own, ownOf(root));
    yield* fs.copyFile(`${root}/bin/alloco`, `${home}/bin/alloco`);
    yield* fs.copyFile(`${root}/bin/alloco`, `${root}/bin/alloco.old`);
    for (const path of [`${home}/bin/alloco`, `${root}/bin/alloco.old`]) {
      const copy = yield* settingsOf(path);
      assert.deepStrictEqual(copy, NONE, path);
    }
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
