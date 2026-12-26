import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";

import { type FormOrder, UnsavedForms } from "./UnsavedForms.ts";

const settleAll = Effect.repeat(Effect.yieldNow, { times: 200 });

/** Holds a form that saves as soon as it is told to, and says what it was told. */
const open = Effect.fn("open")(function* (name: string) {
  const { hold, settle } = yield* UnsavedForms;
  const orders = yield* Ref.make<ReadonlyArray<FormOrder>>([]);
  yield* hold(name).pipe(
    Stream.runForEach((order) =>
      Effect.andThen(
        Ref.update(orders, (before) => [...before, order]),
        order === "save" ? settle(name) : Effect.void,
      ),
    ),
    Effect.forkScoped,
  );
  return orders;
});

layer(UnsavedForms.layer, { buildPerTest: true })("UnsavedForms", (it) => {
  it.effect("saves a form asked for at any moment of another form's save", () =>
    Effect.forEach(
      Array.from({ length: 200 }, (_, wait) => wait),
      Effect.fnUntraced(function* (wait) {
        const { save, changes } = yield* UnsavedForms;
        const first = yield* open("name");
        const second = yield* open("limits");
        yield* settleAll;
        const saving = yield* Effect.forkScoped(save(["name"]));
        yield* Effect.repeat(Effect.yieldNow, { times: wait });
        yield* save(["limits"]);
        yield* Fiber.join(saving);
        yield* settleAll;
        const told = [yield* Ref.get(first), yield* Ref.get(second)];
        const each = ["freeze", "save"] as const;
        assert.deepStrictEqual(told, [each, each], `after ${wait}`);
        const state = yield* Stream.runHead(changes);
        assert.isFalse(Option.getOrThrow(state).saving);
      }, Effect.scoped),
      { concurrency: 1, discard: true },
    ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
  );
});
