import type { System } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as SystemLogs from "./SystemLogs.ts";

const AT = Date.UTC(2026, 11, 6, 12);

/** A line as the node's logger writes it, `millis` after `AT`; `extra` is more JSON fields. */
const lineAt = (millis: number, message: string, level: string | null = "INFO", extra = "") =>
  `{"message":"${message}",${level === null ? "" : `"level":"${level}",`}"timestamp":"${DateTime.formatIso(DateTime.makeUnsafe(AT + millis))}"${extra}}`;

const fileOf = (lines: ReadonlyArray<string>) => `${Arr.join(lines, "\n")}\n`;

const messages = (logs: System.SystemLogsResponse) =>
  Arr.map(logs.entries, (entry) => entry.message);

describe("SystemLogs", () => {
  it.effect("reads rotated files newest first and skips what is not a whole line", () =>
    Effect.gen(function* () {
      const texts = [
        fileOf([lineAt(0, "oldest"), "{torn", lineAt(1, "older")]),
        fileOf([lineAt(2, "old"), '{"message":"no timestamp"}', "plain text"]),
        `${lineAt(3, "newer")}\n{"message":"half`,
      ];
      const logs = yield* SystemLogs.page(texts, {});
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
      const all = yield* SystemLogs.page(texts, {});
      assert.deepStrictEqual(all.counts, { debug: 2, info: 2, warn: 1, error: 2 });

      const loud = yield* SystemLogs.page(texts, { levels: ["WARN", "ERROR"] });
      assert.deepStrictEqual(messages(loud), ["died", "failed", "warned"]);
      assert.deepStrictEqual(loud.counts, all.counts);
      const quiet = yield* SystemLogs.page(texts, { levels: ["INFO"] });
      assert.deepStrictEqual(messages(quiet), ["said", "levelless"]);
      const verbose = yield* SystemLogs.page(texts, { levels: ["DEBUG"] });
      assert.deepStrictEqual(messages(verbose), ["debugged", "traced"]);
      const errors = yield* SystemLogs.page(texts, { levels: ["ERROR"], limit: 1 });
      assert.deepStrictEqual(messages(errors), ["died"]);
      const older = yield* SystemLogs.page(texts, {
        levels: ["ERROR"],
        before: errors.nextCursor ?? "",
      });
      assert.deepStrictEqual(messages(older), ["failed"]);
      assert.deepStrictEqual(older.counts, all.counts);

      const unit = yield* SystemLogs.page(texts, { search: "  UNT_1 " });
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
      const read: Array<string> = [];
      let before: string | undefined;
      do {
        const next = yield* SystemLogs.page([fileOf(burst)], { limit: 2, before });
        assert.lengthOf(next.entries, 2);
        read.push(...Arr.map(next.entries, (entry) => entry.raw));
        before = next.nextCursor ?? undefined;
      } while (before !== undefined && read.length < 50);
      assert.deepStrictEqual(read, Arr.reverse(burst));
    }),
  );

  it.effect("keeps its place while lines are logged and files rotate away", () =>
    Effect.gen(function* () {
      const middle = [lineAt(2, "c"), lineAt(3, "d"), lineAt(3, "d2")];
      const head = yield* SystemLogs.page([fileOf(middle), fileOf([lineAt(4, "e")])], { limit: 3 });
      assert.deepStrictEqual(messages(head), ["e", "d2", "d"]);
      const before = head.nextCursor ?? "";
      const newest = fileOf([lineAt(4, "e"), lineAt(5, "f")]);
      const next = yield* SystemLogs.page([fileOf(middle), newest], { before });
      assert.deepStrictEqual(messages(next), ["c"]);
      const gone = yield* SystemLogs.page([newest], { before });
      assert.deepStrictEqual(gone.entries, []);
      assert.isNull(gone.nextCursor);
      assert.deepStrictEqual(gone.counts, { debug: 0, info: 2, warn: 0, error: 0 });
    }),
  );
});
