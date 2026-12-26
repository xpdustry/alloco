/**
 * A ring nobody writes to or reads still ages out, and a deleted unit's ring goes whole: the
 * sweep is what keeps both bounded, not the next append or read.
 */
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as Masking from "#engine/Masking.ts";

import * as Ring from "./ConsoleRingBuffer.ts";

const IDLE = "unt_01jz0000000000000000000001";
const DELETED = "unt_01jz0000000000000000000002";
const LIVE = "unt_01jz0000000000000000000003";
const NEW = "unt_01jz0000000000000000000004";

const tempDir = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-ring-sweep-" }),
);

const filesOf = (dir: string, unitId: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.flatMap(fs.exists(`${dir}/${unitId}`), (exists) =>
      exists ? fs.readDirectory(`${dir}/${unitId}`) : Effect.succeed([]),
    ),
  );

const bytesOf = (dir: string, unitId: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.flatMap(filesOf(dir, unitId), (names) =>
      Effect.map(
        Effect.forEach(names, (name) => fs.stat(`${dir}/${unitId}/${name}`), { concurrency: 1 }),
        Arr.reduce(0, (sum, info) => sum + Number(info.size)),
      ),
    ),
  );

layer(BunFileSystem.layer, { buildPerTest: true })("console ring sweep", (it) => {
  describe("Ring.sweep", () => {
    it.effect("ages out idle rings and removes rings no live unit owns", () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const ring = yield* Ring.make({ dir, segmentBytes: 128 });
        const lines = Arr.makeBy(20, (n) => ({
          stream: "stdout" as const,
          text: Masking.ownText(`line ${n}`),
        }));
        for (const unitId of [IDLE, DELETED, LIVE]) yield* ring.append(unitId, lines);
        const written = yield* bytesOf(dir, IDLE);
        assert.isAbove(written, 0);

        // A week and a day with no append or read: only the sweep can notice.
        yield* TestClock.adjust("8 days");
        const swept = yield* ring.sweep(
          // A server made after its rings were listed, and missing from the servers read before it.
          Effect.as(
            ring.append(NEW, [{ stream: "stdout", text: Masking.ownText("first") }]),
            new Set([IDLE, LIVE]),
          ),
        );
        assert.deepStrictEqual(swept, { pruned: 2, removed: 1 });
        const aged = yield* bytesOf(dir, IDLE);
        const deleted = yield* filesOf(dir, DELETED);
        assert.strictEqual(aged, 0);
        assert.deepStrictEqual(deleted, []);
        const created = yield* bytesOf(dir, NEW);
        assert.isAbove(created, 0);

        // Numbering carries on past the sweep: a seq is never reused.
        const next = yield* ring.append(IDLE, [
          { stream: "stdout", text: Masking.ownText("back") },
        ]);
        assert.deepStrictEqual(
          Arr.map(next.lines, (line) => line.seq),
          [21],
        );
        const page = yield* ring.readAfter(IDLE, 0);
        assert.deepStrictEqual(
          Arr.map(page.lines, (line) => line.text),
          ["back"],
        );
      }),
    );

    it.effect("passes over a console directory that does not exist yet", () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const ring = yield* Ring.make({ dir: `${dir}/never` });
        const swept = yield* ring.sweep(Effect.succeed(new Set<string>()));
        assert.deepStrictEqual(swept, { pruned: 0, removed: 0 });
      }),
    );
  });
});
