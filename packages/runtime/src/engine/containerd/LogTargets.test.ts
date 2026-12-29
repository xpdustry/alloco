import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { Label } from "../Labels.ts";
import * as Logs from "./Logs.ts";
import * as LogTargets from "./LogTargets.ts";

const containerOf = (id: string, kind: string) => ({
  id,
  labels: { [Label.kind]: kind },
  output: "logged" as const,
});

it.effect("makes the targets that are missing, and removes those of containers that are gone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const engineDir = yield* fs.makeTempDirectoryScoped();
    const dir = `${engineDir}/log-targets`;
    const targets = LogTargets.make(fs, engineDir);
    yield* targets.repair([containerOf("gone", "server")]);
    yield* fs.writeFileString(`${dir}/gone.json.next`, "[");
    // A worker lives shortly, and its output can contain secrets.
    const workers = ["builder", "helper", "installer"].map((kind) => containerOf(kind, kind));
    yield* targets.repair([containerOf("kept", "server"), ...workers]);
    const names = yield* fs.readDirectory(dir);
    assert.deepStrictEqual(names, ["kept.json"]);
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer)),
);

it("reads as many of a log's last lines as it is asked for", () => {
  const read = (tail?: number) => Logs.linesOf("one\ntwo\nthree", tail);
  assert.deepStrictEqual(read(), ["one\n", "two\n", "three"]);
  assert.deepStrictEqual(read(2), ["two\n", "three"]);
  assert.deepStrictEqual(read(0), []);
});
