import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as BuildOutput from "../BuildOutput.ts";
import * as Masking from "../Masking.ts";
import * as LogTargets from "./LogTargets.ts";

const ID = {
  gone: "a".repeat(64),
  kept: "b".repeat(64),
  new: "d".repeat(64),
};

it.effect("removes what is left of containers that are gone, and nothing else", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const engineDir = yield* fs.makeTempDirectoryScoped();
    const targets = LogTargets.make({ fs, engineDir });
    const server = (id: string) => ({ id, kind: "server", project: "p", server: "s" }) as const;
    yield* targets.prepare;
    yield* targets.write(server(ID.gone));
    yield* targets.write(server(ID.kept));
    yield* targets.write({ ...server("bld_1"), kind: "build" });
    yield* fs.writeFileString(`${targets.dir}/${ID.gone}.json.next`, "[");
    yield* targets.keepOnly(new Set([ID.kept]));
    const names = yield* fs.readDirectory(targets.dir);
    assert.sameMembers(names, ["bld_1.json", `${ID.kept}.json`]);
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
);

it("has no target for a short-lived worker, whose output can contain secrets", () => {
  for (const kind of ["builder", "helper", "installer"]) {
    assert.isTrue(Option.isNone(LogTargets.ofContainer(ID.new, { "alloco.kind": kind })));
  }
});

it.live("keeps a build's output for a day, through a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const engineDir = yield* fs.makeTempDirectoryScoped();
    const { dir } = LogTargets.make({ fs, engineDir });
    const logs = `${engineDir}/logs`;
    const build = {
      id: "bld_1",
      organisation: "xpdustry",
      project: "auth",
      firstLine: Masking.ownText("first"),
    };
    const onNode = <A, E>(use: Effect.Effect<A, E, BuildOutput.BuildOutput>) =>
      Effect.provide(use, BuildOutput.layer({ engineDir }));

    yield* onNode(
      BuildOutput.BuildOutput.use((output) =>
        Effect.all([output.append("bld_1", [Masking.ownText("too early")]), output.open(build)], {
          concurrency: 1,
          discard: true,
        }),
      ),
    );
    yield* onNode(
      BuildOutput.BuildOutput.use((output) =>
        Effect.all(
          [output.open(build), output.append("bld_1", ["one", "two"].map(Masking.ownText))],
          {
            concurrency: 1,
            discard: true,
          },
        ),
      ),
    );
    const log = yield* fs.readFileString(`${logs}/bld_1/output.log`);
    assert.match(log, /^\S+Z stdout F first\n\S+Z stdout F one\n\S+Z stdout F two\n$/u);
    const target = yield* fs.readFileString(`${dir}/bld_1.json`);
    assert.include(target, '"service_name":"xpdustry/auth/build"');

    yield* fs.utimes(`${logs}/bld_1/output.log`, 0, 0);
    yield* onNode(BuildOutput.BuildOutput.use((output) => output.open({ ...build, id: "bld_2" })));
    const left = yield* Effect.all([fs.readDirectory(logs), fs.readDirectory(dir)], {
      concurrency: 1,
    });
    assert.deepStrictEqual(left, [["bld_2"], ["bld_2.json"]]);
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
);
