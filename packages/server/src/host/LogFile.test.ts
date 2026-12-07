import { FileMode } from "@alloco/contract";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import * as LogFile from "./LogFile.ts";

const at = (second: number) => Date.UTC(2026, 11, 4, 6, 0, second);
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const lineOf = (n: number) => `{"message":"line ${n}","level":"INFO","timestamp":"${iso(at(n))}"}`;

const Line = Schema.Struct({
  message: Schema.String,
  level: Schema.String,
  timestamp: Schema.String,
  annotations: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeLines = Schema.decodeUnknownEffect(Schema.Array(Schema.fromJsonString(Line)));

/** Node's calls, on a disk that can fill: each write then lands `room` bytes and fails ENOSPC. */
const fillable = () => {
  let room: number | undefined;
  const files: LogFile.Files = {
    ...LogFile.nodeFiles,
    writeSync: (fd, bytes, offset) => {
      if (room === undefined) return LogFile.nodeFiles.writeSync(fd, bytes, offset);
      if (room === 0) throw new Error("ENOSPC: no space left on device, write");
      const landed = Math.min(room, bytes.length - offset);
      const written = LogFile.nodeFiles.writeSync(fd, bytes.subarray(0, offset + landed), offset);
      room -= written;
      return written;
    },
  };
  return {
    files,
    fill: (bytes: number) => {
      room = bytes;
    },
    free: () => {
      room = undefined;
    },
  };
};

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-log-" }),
);

const platform = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("the node's own log", () => {
  it.effect("reads past a line a full disk tore, and says how many it lost", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir;
      const disk = fillable();
      const log = LogFile.writer(dir, { files: disk.files });
      log.write(lineOf(1), at(1));
      disk.fill(12);
      log.write(lineOf(2), at(2));
      log.write(lineOf(3), at(3));
      disk.free();
      log.write(lineOf(4), at(4));
      log.write(lineOf(5), at(5));

      const raw = yield* fs.readFileString(`${dir}/${LogFile.FILE}`);
      const read = yield* LogFile.read(dir);
      assert.include(raw, `${lineOf(1)}\n${lineOf(2).slice(0, 12)}\n`, "line 2 torn, then ended");
      const lines = yield* decodeLines(read);
      assert.deepStrictEqual(
        Arr.map(lines, (line) => line.message),
        ["line 1", "log.lines_lost", "line 4", "line 5"],
      );
      assert.deepInclude(lines[1], {
        level: "WARN",
        timestamp: iso(at(4)),
        annotations: { count: 2, since: iso(at(2)) },
      });
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("never throws, and writes again once it can", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = `${yield* tempDir}/log`;
      let refuse = true;
      const log = LogFile.writer(dir, {
        files: {
          ...LogFile.nodeFiles,
          openSync: (path, mode) => {
            if (refuse) throw new Error("EACCES: permission denied, open");
            return LogFile.nodeFiles.openSync(path, mode);
          },
        },
      });
      log.write(lineOf(1), at(1));
      refuse = false;
      log.write(lineOf(2), at(2));
      const read = yield* LogFile.read(dir);
      const lines = yield* decodeLines(read);
      assert.deepStrictEqual(
        Arr.map(lines, (line) => line.message),
        ["log.lines_lost", "line 2"],
      );
      const directory = yield* fs.stat(dir);
      const file = yield* fs.stat(`${dir}/${LogFile.FILE}`);
      assert.isTrue(FileMode.isPrivate(FileMode.fromStat(directory.mode)));
      assert.isTrue(FileMode.isPrivate(FileMode.fromStat(file.mode)));
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("keeps at most its files, each under its size, the newest lines in order", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir;
      const maxBytes = 4 * (lineOf(10).length + 1);
      const log = LogFile.writer(dir, { maxBytes, keep: 3 });
      for (const n of Arr.range(10, 39)) log.write(lineOf(n), at(n));

      const listed = yield* fs.readDirectory(dir);
      const names = Arr.sort(listed, Order.String);
      assert.deepStrictEqual(names, [LogFile.FILE, `${LogFile.FILE}.1`, `${LogFile.FILE}.2`]);
      for (const name of names) {
        const info = yield* fs.stat(`${dir}/${name}`);
        assert.isAtMost(Number(info.size), maxBytes);
      }
      const read = yield* LogFile.read(dir);
      const lines = yield* decodeLines(read);
      assert.deepStrictEqual(
        Arr.map(lines, (line) => line.message),
        Arr.map(Arr.range(30, 39), (n) => `line ${n}`),
      );
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it("knows when a whole line was logged, and nothing of a torn one", () => {
    assert.deepStrictEqual(LogFile.timeOf(lineOf(7)), Option.some(at(7)));
    assert.isTrue(Option.isNone(LogFile.timeOf(lineOf(7).slice(0, 20))));
    assert.isTrue(Option.isNone(LogFile.timeOf("")));
  });
});
