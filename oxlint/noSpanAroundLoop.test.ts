import { describe } from "vitest";

import { noSpanAroundLoop } from "./noSpanAroundLoop.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noSpanAroundLoop, {
  filename: "packages/server/src/lifecycle/UnitReconciler.ts",
});

describe("alloco/no-span-around-loop", () => {
  rule.valid(
    "allows an endless loop in a function without a span",
    `const loop = Effect.fnUntraced(function* (unitId) {
       while (true) {
         yield* Queue.take(queue);
         yield* pass(unitId);
       }
     });`,
  );

  rule.valid(
    "allows an endless loop in a bare generator",
    `const expiry = Effect.gen(function* () {
       for (;;) {
         yield* untilExpiry;
       }
     });`,
  );

  rule.valid(
    "allows a loop with a condition inside a span",
    `const drain = Effect.fn("Queue.drain")(function* () {
       while (pending.length > 0) {
         yield* send(pending.shift());
       }
     });`,
  );

  rule.valid(
    "allows a counted loop inside a span",
    `const attempt = Effect.fn("Start.attempt")(function* () {
       for (let n = 1; n <= ATTEMPTS; n += 1) {
         yield* once(n);
       }
     });`,
  );

  rule.valid(
    "allows an endless loop that runs no effect",
    `const parse = Effect.fn("Codec.parse")(function* (text) {
       const found = [];
       for (;;) {
         const next = text.indexOf(",", found.at(-1) ?? 0);
         if (next === -1) break;
         found.push(next);
       }
       return yield* Effect.succeed(found);
     });`,
  );

  rule.valid(
    "allows an endless loop in a callback defined inside a span",
    `const make = Effect.fn("Watcher.make")(function* () {
       const onEvent = (event) => Effect.fnUntraced(function* () {
         for (;;) {
           yield* handle(event);
         }
       });
       return { onEvent };
     });`,
  );

  rule.invalid(
    "reports while (true) in a named Effect.fn",
    `const loop = Effect.fn("UnitReconciler.loop")(function* (unitId) {
       while (true) {
         yield* Queue.take(queue);
         yield* pass(unitId);
       }
     });`,
  );

  rule.invalid(
    "reports for (;;) in a named Effect.fn that starts its own trace",
    `const follow = Effect.fn("ConsoleAttach.follow", { root: true })(function* (unitId) {
       for (;;) {
         yield* attachOnce(unitId);
       }
     });`,
  );

  rule.invalid(
    "reports do-while (true) in a named Effect.fn",
    `const loop = Effect.fn("Poll.loop")(function* () {
       do {
         yield* tick;
       } while (true);
     });`,
  );

  rule.invalid(
    "reports a for loop with no condition",
    `const reconcile = Effect.fn("Start.reconcile")(function* () {
       for (let attempt = 1; ; attempt += 1) {
         const done = yield* once(attempt);
         if (done) return;
       }
     });`,
  );

  rule.invalid(
    "reports a loop in a generator defined inside a named Effect.fn",
    `const serve = Effect.fn("ConsoleSession.serve")(function* (session) {
       const expiry = Effect.gen(function* () {
         for (;;) {
           yield* untilExpiry;
           yield* session.restand;
         }
       });
       yield* Effect.raceAllFirst([output, expiry]);
     });`,
  );

  rule.invalid(
    "reports a generator piped into a span",
    `const consume = Effect.gen(function* () {
       while (true) {
         yield* handle(yield* Queue.take(events));
       }
     }).pipe(Effect.withSpan("UnitReconciler.consume"));`,
  );

  rule.invalid(
    "reports a generator wrapped in a span",
    `const consume = Effect.withSpan(
       Effect.gen(function* () {
         while (true) {
           yield* handle(yield* Queue.take(events));
         }
       }),
       "UnitReconciler.consume",
     );`,
  );
});
