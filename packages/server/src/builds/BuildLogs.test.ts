import { Ids } from "@alloco/contract";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { BuildLogs, layer, pageOf } from "./BuildLogs.ts";

const lines = (count: number, text: string) => Arr.makeBy(count, () => Masking.ownText(text));

it.effect("bounds what it keeps of each build, and keeps its line numbers", () =>
  Effect.gen(function* () {
    const logs = yield* BuildLogs;
    const build = yield* Ids.make("bld");
    yield* logs.append(build, lines(3000, "x".repeat(960)));
    yield* logs.append(build, [Masking.ownText("last")]);
    const kept = yield* logs.read(build);
    if (kept === undefined) return assert.fail("nothing kept");
    assert.strictEqual(kept.dropped + kept.lines.length, 3001);
    assert.isAtMost(kept.size, 2 * 1024 * 1024);
    const first = pageOf(kept, 0);
    assert.strictEqual(first.entries[0]?.seq, kept.dropped + 1);
    assert.isTrue(first.hasMore);
    const last = pageOf(kept, 3000);
    assert.deepStrictEqual(last, {
      entries: [{ seq: 3001, text: "last" }],
      next: 3001,
      hasMore: false,
    });

    const newer = yield* Effect.forEach(Arr.range(1, 8), () => Ids.make("bld"), { concurrency: 1 });
    yield* Effect.forEach(newer, (id) => logs.append(id, lines(1, "line")), { concurrency: 1 });
    const pushedOut = yield* logs.read(build);
    assert.isUndefined(pushedOut, "eight later builds push it out");
  }).pipe(Effect.provide(layer)),
);
