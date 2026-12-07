import type { System } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as LogScan from "./LogScan.ts";

const AT = Date.UTC(2026, 11, 6, 12);

/** A line as the node's logger writes it, `millis` after `AT`; `extra` is more JSON fields. */
const lineAt = (millis: number, message: string, level: string | null = "INFO", extra = "") =>
  `{"message":"${message}",${level === null ? "" : `"level":"${level}",`}"timestamp":"${DateTime.formatIso(DateTime.makeUnsafe(AT + millis))}"${extra}}`;

const fileOf = (lines: ReadonlyArray<string>) => `${Arr.join(lines, "\n")}\n`;

const messages = (logs: System.SystemLogsResponse) =>
  Arr.map(logs.entries, (entry) => entry.message);

/** Every page `query` reads through `texts` at each step, following each `nextCursor`. */
const pages = Effect.fn("LogScanTest.pages")(function* (
  texts: (step: number) => ReadonlyArray<string>,
  query: LogScan.Query,
) {
  const read: Array<System.SystemLogsResponse> = [];
  let before: string | undefined;
  do {
    const next = yield* LogScan.page(texts(read.length), { ...query, before });
    read.push(next);
    before = next.nextCursor ?? undefined;
  } while (before !== undefined && read.length < 50);
  return read;
});

describe("LogScan", () => {
  it.effect("reads rotated files newest first and skips what is not a whole line", () =>
    Effect.gen(function* () {
      const texts = [
        fileOf([lineAt(0, "oldest"), "{torn", lineAt(1, "older")]),
        fileOf([lineAt(2, "old"), '{"message":"no timestamp"}', "plain text"]),
        `${lineAt(3, "newer")}\n{"message":"half`,
      ];
      const logs = yield* LogScan.page(texts, {});
      assert.deepStrictEqual(messages(logs), ["newer", "old", "older", "oldest"]);
      assert.isNull(logs.nextCursor);
    }),
  );

  it.effect("keeps the levels asked and counts every bucket the search matches", () =>
    Effect.gen(function* () {
      const texts = [
        fileOf([
          lineAt(0, "traced", "TRACE"),
          lineAt(1, "debugged", "DEBUG"),
          lineAt(2, "levelless", null),
          lineAt(3, "said", "INFO", ',"annotations":{"unitId":"unt_1"}'),
          lineAt(4, "warned", "WARN", ',"annotations":{"unitId":"unt_1"}'),
          lineAt(5, "failed", "ERROR", ',"cause":"Error: Unit unt_1 broke"'),
          lineAt(6, "died", "FATAL"),
        ]),
      ];
      const all = yield* LogScan.page(texts, {});
      assert.deepStrictEqual(all.counts, { debug: 2, info: 2, warn: 1, error: 2 });

      const loud = yield* LogScan.page(texts, { levels: ["WARN", "ERROR"] });
      assert.deepStrictEqual(messages(loud), ["died", "failed", "warned"]);
      assert.deepStrictEqual(loud.counts, all.counts);
      const quiet = yield* LogScan.page(texts, { levels: ["INFO"] });
      assert.deepStrictEqual(messages(quiet), ["said", "levelless"]);
      const verbose = yield* LogScan.page(texts, { levels: ["DEBUG"] });
      assert.deepStrictEqual(messages(verbose), ["debugged", "traced"]);
      const errors = yield* LogScan.page(texts, { levels: ["ERROR"], limit: 1 });
      assert.deepStrictEqual(messages(errors), ["died"]);
      const older = yield* LogScan.page(texts, {
        levels: ["ERROR"],
        before: errors.nextCursor ?? "",
      });
      assert.deepStrictEqual(messages(older), ["failed"]);
      assert.deepStrictEqual(older.counts, all.counts);

      const unit = yield* LogScan.page(texts, { search: "  UNT_1 " });
      assert.deepStrictEqual(messages(unit), ["failed", "warned", "said"]);
      assert.deepStrictEqual(unit.counts, { debug: 0, info: 1, warn: 1, error: 1 });
    }),
  );

  it.effect("pages through lines logged in one millisecond, identical ones included", () =>
    Effect.gen(function* () {
      const burst = [
        lineAt(5, "before"),
        lineAt(7, "same"),
        lineAt(7, "other"),
        lineAt(7, "same"),
        lineAt(7, "same"),
        lineAt(7, "other"),
        lineAt(7, "last"),
        lineAt(9, "after"),
      ];
      const read = yield* pages(() => [fileOf(burst)], { limit: 2 });
      assert.deepStrictEqual(
        Arr.flatMap(read, (logs) => Arr.map(logs.entries, (entry) => entry.raw)),
        Arr.reverse(burst),
      );
      assert.deepStrictEqual(
        Arr.map(read, (logs) => logs.entries.length),
        [2, 2, 2, 2],
      );
    }),
  );

  it.effect("keeps its place while lines are logged and files rotate between pages", () =>
    Effect.gen(function* () {
      const first = [lineAt(0, "a"), lineAt(1, "b"), lineAt(2, "c")];
      const second = [lineAt(3, "d"), lineAt(4, "e"), lineAt(4, "f")];
      const logged = [lineAt(4, "g"), lineAt(4, "f"), lineAt(5, "h")];
      const read = yield* pages(
        (step) =>
          step === 0
            ? [fileOf(first), fileOf(second)]
            : // Lines logged into the anchor's millisecond, then a rotation into a new file.
              [fileOf(first), fileOf(second), fileOf(logged)],
        { limit: 2 },
      );
      assert.deepStrictEqual(Arr.map(read, messages), [
        ["f", "e"],
        ["d", "c"],
        ["b", "a"],
      ]);
    }),
  );

  it.effect("reads on from before a cursor whose line rotated away", () =>
    Effect.gen(function* () {
      const oldest = [lineAt(0, "a"), lineAt(1, "b")];
      const middle = [lineAt(2, "c"), lineAt(3, "d")];
      const newest = [lineAt(3, "d2"), lineAt(4, "e"), lineAt(5, "f")];
      const head = yield* LogScan.page([fileOf(middle), fileOf(newest)], { limit: 4 });
      assert.deepStrictEqual(messages(head), ["f", "e", "d2", "d"]);
      const cursor = head.nextCursor ?? "";

      // The anchor's file is gone, older lines stay: the page starts before its millisecond, so
      // the line shown beside it in that millisecond is not shown twice.
      const resumed = yield* LogScan.page([fileOf(oldest), fileOf(newest)], { before: cursor });
      assert.deepStrictEqual(messages(resumed), ["b", "a"]);
      assert.isNull(resumed.nextCursor);

      // Rotation took the anchor and everything older: nothing is left to read.
      const gone = yield* LogScan.page([fileOf(newest), fileOf([lineAt(6, "g")])], {
        before: cursor,
      });
      assert.deepStrictEqual(gone.entries, []);
      assert.isNull(gone.nextCursor);
      assert.deepStrictEqual(gone.counts, { debug: 0, info: 4, warn: 0, error: 0 });
    }),
  );

  it.effect("scans a log far longer than one yielding batch", () =>
    Effect.gen(function* () {
      const lines = Arr.makeBy(9_000, (index) =>
        lineAt(index, `line ${index}`, index % 3 === 0 ? "WARN" : "INFO"),
      );
      const logs = yield* LogScan.page([fileOf(lines)], { levels: ["WARN"], limit: 2 });
      assert.deepStrictEqual(messages(logs), ["line 8997", "line 8994"]);
      assert.deepStrictEqual(logs.counts, { debug: 0, info: 6_000, warn: 3_000, error: 0 });
      assert.isNotNull(logs.nextCursor);
    }),
  );
});
