import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as BuildOutput from "./BuildOutput.ts";
import * as LogTargets from "./containerd/LogTargets.ts";
import * as Masking from "./Masking.ts";

it.live("keeps the files of a build for a day, through restarts", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const engineDir = yield* fs.makeTempDirectoryScoped();
    const open = (id: string) =>
      BuildOutput.BuildOutput.use((output) =>
        output.open({ id, organisation: "xpdustry", project: "auth" }, Masking.ownText("first")),
      ).pipe(Effect.provide(BuildOutput.layer(engineDir)));
    const left = Effect.all(
      [fs.readDirectory(`${engineDir}/logs`), fs.readDirectory(`${engineDir}/log-targets`)],
      { concurrency: 1 },
    );
    yield* open("bld_1");
    yield* open("bld_1");
    const log = yield* fs.readFileString(`${engineDir}/logs/bld_1/output.log`);
    assert.match(log, /^\S+Z stdout F first\n$/u);
    yield* LogTargets.make(fs, engineDir).repair([]);
    const repaired = yield* left;
    assert.deepStrictEqual(repaired, [["bld_1"], ["bld_1.json"]]);

    yield* fs.utimes(`${engineDir}/logs/bld_1/output.log`, 0, 0);
    yield* open("bld_2");
    const swept = yield* left;
    assert.deepStrictEqual(swept, [["bld_2"], ["bld_2.json"]]);
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
);
