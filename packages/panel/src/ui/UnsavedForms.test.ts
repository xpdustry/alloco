import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";

import { type FormOrder, SOURCE_FORM, UnsavedForms } from "./UnsavedForms.ts";

const settleAll = Effect.repeat(Effect.yieldNow, { times: 200 });

/** Holds a form that saves as soon as it is told to, and says what it was told. */
const open = Effect.fn("open")(function* (name: string, saves = true) {
  const { hold, settle } = yield* UnsavedForms;
  const orders = yield* Ref.make<ReadonlyArray<FormOrder>>([]);
  yield* hold(name).pipe(
    Stream.runForEach((order) =>
      Effect.andThen(
        Ref.update(orders, (before) => [...before, order]),
        order === "save" ? settle(name, saves) : Effect.void,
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

  it.effect("saves a form asked for during another's save once that one is done", () =>
    Effect.gen(function* () {
      const { hold, save, settle, changes } = yield* UnsavedForms;
      const told = yield* Ref.make<ReadonlyArray<string>>([]);
      for (const name of ["name", "limits", "ports"]) {
        yield* hold(name).pipe(
          Stream.runForEach((order) => Ref.update(told, (all) => [...all, `${order} ${name}`])),
          Effect.forkScoped,
        );
      }
      yield* settleAll;
      for (const names of [["name"], ["limits"], ["limits"], null]) {
        yield* save(names);
        yield* settleAll;
      }
      const asked = ["freeze name", "save name", "freeze limits", "freeze ports"];
      const during = yield* Ref.get(told);
      assert.deepStrictEqual(during, asked);
      for (const name of ["name", "limits", "ports"]) {
        yield* settle(name);
        yield* settleAll;
      }
      const after = yield* Ref.get(told);
      assert.deepStrictEqual(after, [...asked, "save limits", "save ports"]);
      const state = yield* Stream.runHead(changes);
      assert.isFalse(Option.getOrThrow(state).saving);
    }),
  );

  it.effect("still saves after the page that asked went away at any moment", () =>
    Effect.forEach(
      Array.from({ length: 100 }, (_, ops) => ops + 1),
      Effect.fnUntraced(function* (ops) {
        const { save, changes } = yield* UnsavedForms;
        const orders = yield* open("limits");
        yield* settleAll;
        const asked = yield* save(["limits"]).pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, ops),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(asked);
        yield* settleAll;
        yield* Ref.set(orders, []);
        yield* save(["limits"]);
        yield* settleAll;
        const again = yield* Ref.get(orders);
        assert.deepStrictEqual(again, ["freeze", "save"], `after ${ops}`);
        const state = yield* Stream.runHead(changes);
        assert.isFalse(Option.getOrThrow(state).saving);
      }, Effect.scoped),
      { concurrency: 1, discard: true },
    ),
  );

  it.effect.each([
    { settings: "saved", source: ["freeze", "save"] },
    { settings: "refused", source: ["freeze", "release"] },
  ] as const)("deploys last, and only over settings that are $settings", ({ settings, source }) =>
    Effect.gen(function* () {
      const { save, changes } = yield* UnsavedForms;
      const deployed = yield* open(SOURCE_FORM);
      const rollback = yield* open("Automatic rollback", settings === "saved");
      yield* settleAll;
      yield* save(null);
      yield* settleAll;
      const told = [yield* Ref.get(rollback), yield* Ref.get(deployed)];
      assert.deepStrictEqual(told, [["freeze", "save"], source]);
      const state = yield* Stream.runHead(changes);
      assert.isFalse(Option.getOrThrow(state).saving);
      yield* Ref.set(deployed, []);
      yield* save([SOURCE_FORM]);
      yield* settleAll;
      const again = yield* Ref.get(deployed);
      assert.deepStrictEqual(again, ["freeze", "save"], "it can be asked again");
    }),
  );
});
