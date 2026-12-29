import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ContainerdVolumes from "./ContainerdVolumes.ts";

layer(BunServices.layer, { buildPerTest: true })("ContainerdVolumes", (it) => {
  it.effect("does not take a directory made in place of a missing one for the volume", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-volumes-" });
      const volumes = ContainerdVolumes.make({
        fs,
        dir: `${root}/engine`,
        installation: "test",
        userOf: () => Effect.succeedNone,
      });
      const device = `${root}/world`;
      yield* fs.makeDirectory(device);
      yield* volumes.createVolume({ name: "world", kind: "volume", device });
      yield* fs.remove(device, { recursive: true });
      const missing = yield* Effect.flip(volumes.inspectVolume("world"));
      assert.strictEqual(missing._tag, "EngineNotFound");
      yield* fs.makeDirectory(device);
      const replaced = yield* Effect.flip(volumes.inspectVolume("world"));
      assert.strictEqual(replaced._tag, "EngineNotFound");
      yield* volumes.createVolume({ name: "world", kind: "volume", device });
      const back = yield* volumes.inspectVolume("world");
      assert.strictEqual(back.mountpoint, device);
    }),
  );

  it.effect("keeps a volume that a container uses, running or not", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-volumes-" });
      let user = Option.some("c1");
      const volumes = ContainerdVolumes.make({
        fs,
        dir,
        installation: "test",
        userOf: () => Effect.sync(() => user),
      });
      const { mountpoint } = yield* volumes.createVolume({ name: "world", kind: "volume" });
      yield* fs.writeFileString(`${mountpoint}/level.dat`, "level");
      const refused = yield* Effect.flip(volumes.removeVolume("world"));
      assert.include(refused.message, "Container c1 uses the volume world.");
      const kept = yield* fs.readFileString(`${mountpoint}/level.dat`);
      assert.strictEqual(kept, "level");
      user = Option.none();
      yield* volumes.removeVolume("world");
      const isThere = yield* fs.exists(mountpoint);
      assert.isFalse(isThere);
    }),
  );
});
