import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Host from "../../host/Host.ts";
import { NOT_THE_VOLUME } from "../../host/VolumeRoots.ts";
import { Label } from "../Labels.ts";
import * as ContainerdVolumes from "./ContainerdVolumes.ts";

const spec = { name: "world", kind: "volume" } as const;

const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-volumes-" });
  const device = `${root}/world`;
  yield* fs.makeDirectory(device);
  const volumes = ContainerdVolumes.make({
    fs,
    dir: `${root}/engine`,
    installation: "test",
    userOf: () => Effect.succeedNone,
  });
  const host = yield* Effect.map(Layer.build(Host.layer()), Context.get(Host.Host));
  return { fs, root, device, volumes, host };
});

layer(BunServices.layer, { buildPerTest: true })("ContainerdVolumes", (it) => {
  it.effect("knows its directory from another at the same path, and finds it when it is back", () =>
    Effect.gen(function* () {
      const { fs, device, volumes, host } = yield* setUp;
      yield* volumes.createVolume({ ...spec, device });
      yield* fs.writeFileString(`${device}/level.dat`, "world");
      yield* fs.rename(device, `${device}.away`);
      const missing = yield* Effect.flip(volumes.inspectVolume("world"));
      assert.deepInclude(missing, {
        _tag: "EngineNotFound",
        refused: { directory: device, isReplaced: true },
      });

      yield* fs.makeDirectory(device);
      yield* fs.writeFileString(`${device}/stray`, "from an earlier accident");
      yield* Effect.flip(volumes.inspectVolume("world"));
      yield* Effect.flip(volumes.locate("start container", "world"));
      const kept = yield* Effect.flip(volumes.removeVolume("world"));
      assert.strictEqual(kept._tag, "EngineNotFound", "its disk may come back");
      const refusals = yield* Effect.forEach(
        [
          host.listDir(device, "", { limit: 1 }),
          host.statPath(device, "stray"),
          host.walkTree(device, () => {}),
          host.walkDiskUsage(device),
          host.removeTreeAt(device, "stray"),
          host.removeTree(device),
          host.verifyNoSymlinkPath(device, "plugins", { createMissingDirs: true }),
        ],
        (use) => Effect.flip(Effect.asVoid<unknown, { readonly message: string }, never>(use)),
        { concurrency: 1 },
      );
      for (const { message } of refusals) assert.include(message, NOT_THE_VOLUME);
      const quota = yield* Effect.flip(host.getVolumeProject(device));
      assert.strictEqual(quota._tag, "QuotaError");
      const left = yield* fs.readDirectory(device);
      assert.deepStrictEqual(left, ["stray"], "nothing was changed");

      yield* fs.rename(device, `${device}.mountpoint`);
      yield* fs.rename(`${device}.away`, device);
      const back = yield* volumes.inspectVolume("world");
      assert.strictEqual(back.mountpoint, device);
      const listed = yield* host.listDir(device, "", { limit: 1 });
      assert.strictEqual(listed._tag, "listed");
    }),
  );

  it.effect(
    "takes no directory for a volume recorded before identities until one is accepted",
    () =>
      Effect.gen(function* () {
        const { fs, root, device, volumes, host } = yield* setUp;
        yield* fs.makeDirectory(`${root}/engine/world`, { recursive: true });
        yield* fs.writeFileString(
          `${root}/engine/world/volume.json`,
          `{"name":"world","labels":{"${Label.installation}":"test","${Label.kind}":"volume"},"device":"${device}"}`,
        );
        yield* volumes.expectAll;
        const old = yield* Effect.flip(volumes.inspectVolume("world"));
        assert.deepInclude(old, { refused: { directory: device, isReplaced: false } });
        yield* Effect.flip(host.listDir(device, "", { limit: 1 }));
        const found = yield* host.lookAtRoot(device);
        yield* volumes.createVolume({ ...spec, device, root: Option.getOrThrow(found) });
        const accepted = yield* volumes.inspectVolume("world");
        assert.deepStrictEqual(accepted.root, Option.getOrThrow(found));
        yield* host.listDir(device, "", { limit: 1 });
      }),
  );
});
