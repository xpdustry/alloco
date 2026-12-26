import { Ids } from "@alloco/contract";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { BuildLogs, layer } from "./BuildLogs.ts";

const build = (n: number) => Ids.BuildId.make(`bld_0${String(n).padStart(25, "0")}`);

/** Every line the buffer still holds for `id`, read page by page. */
const all = Effect.fn("all")(function* (id: Ids.BuildId) {
  const logs = yield* BuildLogs;
  const lines: Array<{ readonly seq: number; readonly text: string }> = [];
  let after = 0;
  for (;;) {
    const page = yield* logs.read(id, after);
    if (Option.isNone(page)) return undefined;
    lines.push(...page.value.entries);
    if (!page.value.hasMore) return lines;
    after = page.value.next;
  }
});

describe("BuildLogs", () => {
  it.effect("keeps the newest 20,000 lines, numbered from the first", () =>
    Effect.gen(function* () {
      const logs = yield* BuildLogs;
      for (let chunk = 0; chunk < 25; chunk++) {
        yield* logs.append(
          build(1),
          Array.from({ length: 1000 }, (_, index) =>
            Masking.ownText(`line ${chunk * 1000 + index + 1}`),
          ),
        );
      }
      const lines = (yield* all(build(1))) ?? [];
      assert.strictEqual(lines.length, 20_000);
      assert.deepStrictEqual(lines[0], { seq: 5001, text: "line 5001" });
      assert.deepStrictEqual(lines.at(-1), { seq: 25_000, text: "line 25000" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps at most 2 MiB of UTF-8, counting multi-byte characters", () =>
    Effect.gen(function* () {
      const logs = yield* BuildLogs;
      // 1,000 characters of 3 UTF-8 bytes each: 700 such lines fit in 2 MiB, 699 of them whole.
      const wide = "€".repeat(1000);
      for (let index = 0; index < 800; index++)
        yield* logs.append(build(1), [Masking.ownText(wide)]);
      const lines = (yield* all(build(1))) ?? [];
      assert.strictEqual(lines.length, Math.floor((2 * 1024 * 1024) / 3000));
      assert.strictEqual(lines.at(-1)?.seq, 800);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("holds the eight builds appended to last", () =>
    Effect.gen(function* () {
      const logs = yield* BuildLogs;
      for (let n = 1; n <= 9; n++) yield* logs.append(build(n), [Masking.ownText(`build ${n}`)]);
      yield* logs.append(build(2), [Masking.ownText("again")]);
      yield* logs.append(build(10), [Masking.ownText("build 10")]);
      const first = yield* all(build(1));
      const third = yield* all(build(3));
      const again = yield* all(build(2));
      assert.isUndefined(first);
      assert.isUndefined(third);
      assert.deepStrictEqual(again, [
        { seq: 1, text: "build 2" },
        { seq: 2, text: "again" },
      ]);
    }).pipe(Effect.provide(layer)),
  );
});
