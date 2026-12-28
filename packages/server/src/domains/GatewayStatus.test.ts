import { assert, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";

import { Caddy } from "./Caddy.ts";
import * as GatewayConfig from "./CaddyConfig.ts";
import { makeGatewayStatus } from "./GatewayStatus.ts";

const OLD = '{"old":true}';
const NEW = '{"new":true}';

it.effect("reads again what a restart overtook, whenever it comes during the read", () => {
  const answers = new Set<string | null>();
  return Effect.forEach(
    Arr.range(0, 60),
    Effect.fnUntraced(function* (yields) {
      let running = OLD;
      const caddy = Caddy.of({
        load: () => Effect.void,
        running: Effect.sync(() => Option.some(Redacted.make(running))),
        certificate: () => Effect.succeed({ state: "pending" }),
      });
      const status = yield* makeGatewayStatus.pipe(Effect.provideService(Caddy, caddy));
      const reading = yield* Effect.forkChild(status.runPass(Effect.result(status.observe)));
      yield* Effect.forEach(
        Arr.makeBy(yields, () => Effect.yieldNow),
        (one) => one,
        {
          concurrency: 1,
          discard: true,
        },
      );
      running = NEW;
      yield* status.forget;
      const answer = yield* Fiber.join(reading);
      assert.isTrue(Result.isSuccess(answer));
      answers.add(Result.getOrThrow(answer));
      const last = yield* status.lastRead;
      const read = Option.getOrNull(last);
      const { appliedHash } = yield* Ref.get(status.state);
      const label = `after ${yields} yields`;
      assert.notStrictEqual(read, OLD, label);
      assert.notStrictEqual(appliedHash, GatewayConfig.hashOf(OLD), label);
      assert.strictEqual(appliedHash === null, read === null, label);
    }),
    { concurrency: 1, discard: true },
  ).pipe(
    Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
    Effect.andThen(
      Effect.sync(() => {
        const both = [OLD, NEW].map((config) => GatewayConfig.hashOf(config));
        assert.sameMembers([...answers], both, "read before the restart, or again after it");
      }),
    ),
  );
});
