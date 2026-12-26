import { FileMode } from "@alloco/contract";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it } from "@effect/vitest";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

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

const MARKER = "alloco.node";

/** `<root>/bin/alloco` of a node, as `place` leaves it. */
const installed = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-binary-" });
  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.makeDirectory(`${root}/engine`);
  yield* fs.makeDirectory(`${root}/data`);
  yield* fs.writeFileString(`${root}/data/launch.json`, LAUNCH);
  yield* fs.writeFileString(`${root}/bin/alloco`, "alloco");
  yield* fs.writeFileString(`${root}/bin/${MARKER}`, "");
  return root;
});
const ownOf = (root: string) => ({
  container: "blue",
  dataDir: `${root}/data`,
  origins: "",
  port: "4190",
  root,
});

it.effect("takes the settings of its node, whose engine directory may be missing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* installed;
    yield* fs.remove(`${root}/engine`);
    const own = yield* settingsOf(`${root}/bin/alloco`);
    assert.deepStrictEqual(own, ownOf(root));
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

it.effect("is standalone without a marker, whatever is beside it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* installed;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-home-" });
    yield* fs.makeDirectory(`${home}/bin`);
    yield* fs.makeDirectory(`${home}/engine`);
    yield* fs.copyFile(`${root}/bin/alloco`, `${home}/bin/alloco`);
    const copy = yield* settingsOf(`${home}/bin/alloco`);
    assert.deepStrictEqual(copy, NONE);
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

it.effect("belongs to a node when run through a link, whatever the marker is", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* installed;
    const links = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-links-" });
    yield* fs.symlink(`${root}/bin/alloco`, `${links}/alloco`);
    const marker = `${root}/bin/${MARKER}`;
    yield* fs.remove(marker);
    yield* fs.symlink("/nowhere", marker);
    const dangling = yield* settingsOf(`${links}/alloco`);
    assert.deepStrictEqual(dangling, ownOf(root));
    yield* fs.remove(marker);
    yield* fs.makeDirectory(marker);
    const directory = yield* settingsOf(`${links}/alloco`);
    assert.deepStrictEqual(directory, ownOf(root));
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);

it.effect("knows the node in the default root before it has a marker", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* installed;
    yield* fs.remove(`${root}/bin/${MARKER}`);
    yield* fs.remove(`${root}/engine`);
    const inDefaultRoot = FileSystem.FileSystem.of({
      ...fs,
      realPath: (path) =>
        fs.realPath(path === "/srv/alloco/bin/alloco" ? `${root}/bin/alloco` : path),
    });
    const found = yield* HostBinary.nodeOf(`${root}/bin/alloco`).pipe(
      Effect.provideService(FileSystem.FileSystem, inDefaultRoot),
    );
    assert.deepStrictEqual(found, Option.some({ root, marker: `${root}/bin/${MARKER}` }));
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
