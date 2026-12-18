import { describe } from "vitest";

import { noRawContextCapture, noRawFork, noRawLoop } from "./noRawFibers.ts";
import { ruleHarness } from "./ruleHarness.ts";

const SERVICE = "packages/server/src/catalog/Domains.ts";

describe("alloco/no-raw-fork", () => {
  const rule = ruleHarness(noRawFork, { filename: SERVICE });

  rule.valid("allows a background fork", "yield* loop.pipe(Background.forkScoped);");

  rule.valid(
    "allows a fiber kept in a map through Background",
    "yield* Background.run(loops, unitId, { onlyIfMissing: true })(loop(unitId));",
  );

  rule.valid(
    "allows a companion attached to its work",
    "yield* work.pipe(Attached.alongside(following));",
  );

  rule.valid(
    "allows making and reading the collections forks go into",
    "const loops = yield* FiberMap.make<string>(); yield* FiberMap.remove(loops, key);",
  );

  rule.valid(
    "allows joining and interrupting",
    "yield* Fiber.join(fiber); Fiber.interrupt(fiber);",
  );

  rule.invalid("reports a fork into the scope, piped", "yield* loop.pipe(Effect.forkScoped);");

  rule.invalid("reports a fork into the scope, called", "yield* Effect.forkScoped(loop);");

  rule.invalid("reports a child fork", "const fiber = yield* Effect.forkChild(follow);");

  rule.invalid("reports a fork into a scope", "yield* Effect.forkIn(pump, scope);");

  rule.invalid(
    "reports a detached fork",
    "yield* look.pipe(Effect.forkDetach({ startImmediately: true }));",
  );

  rule.invalid("reports a fiber run in a map", "yield* FiberMap.run(loops, unitId, loop(unitId));");

  rule.invalid("reports a fiber run in a handle", "yield* FiberHandle.run(consumer, consume);");

  rule.invalid("reports a fiber run in a set", "yield* FiberSet.run(uploads, sending);");

  rule.invalid(
    "reports a run function taken from a collection",
    "const run = yield* FiberSet.runtime(uploads)();",
  );

  rule.invalid(
    "reports a collection made together with its run function",
    "const run = yield* FiberSet.makeRuntime();",
  );

  rule.invalid(
    "reports a run function that answers with a promise",
    "const run = yield* FiberMap.runtimePromise(loops)();",
  );

  rule.invalid(
    "reports a fork through a module imported under another name",
    'import * as Fx from "effect/Effect"; const fiber = Fx.forkScoped(loop);',
  );

  rule.invalid(
    "reports a fork imported by name",
    'import { forkScoped } from "effect/Effect"; const fiber = forkScoped(loop);',
  );

  rule.invalid("reports a fork taken out of its module", "const { forkScoped } = Effect;");

  rule.invalid("reports a fork read by its name as text", 'yield* Effect["forkScoped"](loop);');

  rule.valid(
    "allows other members of a module imported under another name",
    'import * as Fx from "effect/Effect"; const done = Fx.succeed(1);',
  );

  ruleHarness(noRawFork, { filename: "packages/server/src/fibers/Background.ts" }).valid(
    "allows the raw fork where Background wraps it",
    "export const forkScoped = (effect) => Effect.forkScoped(detached(effect));",
  );

  ruleHarness(noRawFork, { filename: "packages/server/src/fibers/Attached.ts" }).valid(
    "allows the raw fork where Attached wraps it",
    "export const during = (companion, use) => Effect.scoped(Effect.flatMap(Effect.forkScoped(companion), use));",
  );

  ruleHarness(noRawFork, { filename: "packages/server/src/fibers/Loops.ts" }).invalid(
    "reports a raw fork in the neighbouring module",
    "yield* Effect.forkScoped(loop);",
  );
});

describe("alloco/no-raw-loop", () => {
  const rule = ruleHarness(noRawLoop, { filename: SERVICE });

  rule.valid(
    "allows a loop through Loops",
    "yield* pass.pipe(Loops.forever, Background.forkScoped);",
  );

  rule.valid(
    "allows repeating through Loops",
    "yield* look.pipe(Loops.repeat({ until: Option.isSome }));",
  );

  rule.valid(
    "allows a stream handled through Loops",
    "yield* events.pipe(Loops.each(handle), Background.forkScoped);",
  );

  rule.valid(
    "allows a retry with a limit, a body and a drain through Bounded",
    "yield* request.pipe(Bounded.retry({ times: 3 })); yield* Bounded.each(body, fill); yield* Bounded.drain(output);",
  );

  rule.valid(
    "allows a retry with no limit through Loops",
    "yield* heal.pipe(Loops.retry(backoff));",
  );

  rule.valid("allows collecting a stream", "const chunks = yield* Stream.runCollect(body);");

  rule.invalid("reports a loop, piped", "yield* pass.pipe(Effect.forever);");

  rule.invalid("reports a loop, called", "yield* Effect.forever(pass);");

  rule.invalid(
    "reports repeating on a schedule",
    'yield* tick.pipe(Effect.repeat(Schedule.spaced("5 seconds")));',
  );

  rule.invalid(
    "reports repeating until",
    "yield* take.pipe(Effect.repeat({ until: (id) => id === unitId }));",
  );

  rule.invalid("reports running on a schedule", "yield* Effect.schedule(tick, every);");

  rule.invalid(
    "reports a loop while a condition holds",
    "yield* Effect.whileLoop({ while: () => open, body: () => take, step: () => {} });",
  );

  rule.invalid(
    "reports a stream's handler, piped",
    "yield* events.pipe(Stream.runForEach(handle));",
  );

  rule.invalid(
    "reports a stream's handler, called",
    "yield* Stream.runForEach(session.lines, onLine);",
  );

  rule.invalid(
    "reports a stream's handler that may stop early",
    "yield* Stream.runForEachWhile(content, (chunk) => Effect.sync(() => scanner.push(chunk)));",
  );

  rule.invalid(
    "reports a retry, even one that ends",
    "yield* request.pipe(Effect.retry({ times: 3, schedule: backoff }));",
  );

  rule.invalid("reports a retry on a schedule", "yield* heal.pipe(Effect.retry(HEAL_RETRY));");

  rule.invalid(
    "reports a stream read for what its stages do",
    "yield* events.pipe(Stream.mapEffect(handle), Stream.runDrain);",
  );

  ruleHarness(noRawLoop, { filename: "packages/server/src/fibers/Bounded.ts" }).valid(
    "allows the raw retry where Bounded wraps it",
    "export const retry = (self, options) => Effect.retry(self, options);",
  );

  ruleHarness(noRawLoop, { filename: "packages/server/src/fibers/Loops.ts" }).valid(
    "allows the raw loop where Loops wraps it",
    "export const forever = (pass) => Effect.forever(Spans.apart(pass));",
  );
});

describe("alloco/no-raw-context-capture", () => {
  const rule = ruleHarness(noRawContextCapture, { filename: SERVICE });

  rule.valid(
    "allows a capture through Spans",
    "const context = yield* Spans.services<HttpClient.HttpClient>();",
  );

  rule.valid("allows reading one service", "const client = yield* HttpClient.HttpClient;");

  rule.valid("allows changing the context", "Effect.updateContext(self, keep);");

  rule.invalid(
    "reports a raw capture",
    "const context = yield* Effect.context<HttpClient.HttpClient>();",
  );

  rule.invalid(
    "reports a context handed to a callback",
    "const run = yield* Effect.contextWith((context) => Effect.succeed(Effect.provide(context)));",
  );

  ruleHarness(noRawContextCapture, {
    filename: "packages/server/src/fibers/Spans.ts",
  }).valid(
    "allows the raw capture where Spans wraps it",
    "export const services = () => Effect.map(Effect.context(), strip);",
  );
});
