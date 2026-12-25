import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as BuildOutput from "../BuildOutput.ts";
import * as LogTargets from "./LogTargets.ts";

const ID = {
  gone: "a".repeat(64),
  kept: "b".repeat(64),
  missed: "c".repeat(64),
  new: "d".repeat(64),
};

it.effect("repairs what a crash left, and keeps builds and a container made while it looks", () =>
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
    yield* targets.reconcile(
      Effect.as(targets.write(server(ID.new)), [server(ID.kept), server(ID.missed)]),
    );
    const names = yield* fs.readDirectory(targets.dir);
    assert.sameMembers(
      names,
      ["bld_1", ID.kept, ID.missed, ID.new].map((id) => `${id}.json`),
    );
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
);

it("has no target for a short-lived worker, whose output can contain secrets", () => {
  for (const kind of ["builder", "helper", "installer"]) {
    assert.isTrue(Option.isNone(LogTargets.ofContainer(ID.new, { "alloco.kind": kind })));
  }
});

it.live("writes a build's output for a day, under its organisation and project", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const engineDir = yield* fs.makeTempDirectoryScoped();
    const { dir } = LogTargets.make({ fs, engineDir });
    const names = { organisation: "xpdustry", project: "auth" };
    yield* Effect.gen(function* () {
      const output = yield* BuildOutput.BuildOutput;
      yield* output.append("bld_1", ["before it opens"]);
      yield* output.open({ id: "bld_1", ...names });
      yield* output.append("bld_1", ["one", "two"]);
      const log = yield* fs.readFileString(`${engineDir}/logs/bld_1/00000001.log`);
      assert.match(log, /^\S+Z stdout F one\n\S+Z stdout F two\n$/u);
      const target = yield* fs.readFileString(`${dir}/bld_1.json`);
      assert.include(target, '"service_name":"xpdustry/auth/build"');

      yield* fs.utimes(`${dir}/bld_1.json`, 0, 0);
      yield* output.open({ id: "bld_2", ...names });
      const whileOpen = yield* fs.readDirectory(dir);
      assert.sameMembers(whileOpen, ["bld_1.json", "bld_2.json"]);
      yield* output.close("bld_1");
      yield* output.open({ id: "bld_3", ...names });
      const after = yield* fs.readDirectory(dir);
      assert.sameMembers(after, ["bld_2.json", "bld_3.json"]);
      const logs = yield* fs.readDirectory(`${engineDir}/logs`);
      assert.deepStrictEqual(logs, []);
    }).pipe(Effect.provide(BuildOutput.layer({ engineDir })));
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
);
