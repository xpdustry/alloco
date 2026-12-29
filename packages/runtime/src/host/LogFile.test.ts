import * as NodeFS from "node:fs";

import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, it, layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LogFile from "./LogFile.ts";
import { modeOf, scene, write } from "./TestHost.ts";

const at = (second: number) => Date.UTC(2026, 11, 4, 6, 0, second);
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const lineOf = (n: number) => `{"message":"line ${n}","level":"INFO","timestamp":"${iso(at(n))}"}`;

layer(BunServices.layer, { buildPerTest: true })("the node's own log", (it) => {
  const messages = (dir: string) =>
    Effect.map(LogFile.read(dir), (lines) =>
      lines.map((line) => LogFile.parseLine(line)?.["message"]),
    );

  it.effect("reads past a line a full disk tore, and says how many it lost", () =>
    Effect.gen(function* () {
      const { dir } = yield* scene();
      let room = Number.POSITIVE_INFINITY;
      const log = LogFile.writer(dir, {
        append: (fd, bytes) => {
          if (room === 0) throw new Error("ENOSPC");
          const written = NodeFS.writeSync(fd, bytes.subarray(0, room));
          room -= written;
          return written;
        },
      });
      log.write(lineOf(1), at(1));
      room = 12;
      log.write(lineOf(2), at(2));
      log.write(lineOf(3), at(3));
      room = Number.POSITIVE_INFINITY;
      log.write(lineOf(4), at(4));
      log.write(lineOf(5), at(5));
      const read = yield* messages(dir);
      assert.deepStrictEqual(read, ["line 1", "log.lines_lost", "line 4", "line 5"]);
      const [, lost = ""] = yield* LogFile.read(dir);
      assert.deepInclude(LogFile.parseLine(lost), {
        timestamp: iso(at(4)),
        annotations: { count: 2, since: iso(at(2)) },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("never throws, and writes again once it can, for alloco's eyes only", () =>
    Effect.gen(function* () {
      const { dir } = yield* scene();
      const log = LogFile.writer(`${dir}/log`);
      write(`${dir}/log`, "in the way");
      log.write(lineOf(1), at(1));
      NodeFS.rmSync(`${dir}/log`);
      log.write(lineOf(2), at(2));
      const read = yield* messages(`${dir}/log`);
      assert.deepStrictEqual(read, ["log.lines_lost", "line 2"]);
      assert.strictEqual(modeOf(`${dir}/log`), 0o700);
      assert.strictEqual(modeOf(`${dir}/log/${LogFile.FILE}`), 0o600);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps at most its files, each under its size, the newest lines in order", () =>
    Effect.gen(function* () {
      const { dir } = yield* scene();
      const maxBytes = 4 * (lineOf(10).length + 1);
      const log = LogFile.writer(dir, { maxBytes, keep: 3 });
      for (let n = 10; n < 40; n += 1) log.write(lineOf(n), at(n));
      const names = NodeFS.readdirSync(dir).toSorted();
      assert.deepStrictEqual(names, [LogFile.FILE, `${LogFile.FILE}.1`, `${LogFile.FILE}.2`]);
      for (const name of names) assert.isAtMost(NodeFS.statSync(`${dir}/${name}`).size, maxBytes);
      const read = yield* messages(dir);
      assert.deepStrictEqual(
        read,
        Array.from({ length: 10 }, (_, index) => `line ${index + 30}`),
      );
    }).pipe(Effect.scoped),
  );
});

it("knows when a whole line was logged, and nothing of a torn one", () => {
  assert.deepStrictEqual(LogFile.timeOf(lineOf(7)), Option.some(at(7)));
  assert.isTrue(Option.isNone(LogFile.timeOf(lineOf(7).slice(0, 20))));
});
