import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import { EngineOffline } from "../EngineErrors.ts";
import { Leases } from "./ContainerdMessages.ts";
import { withLease } from "./Leases.ts";
import * as TestConnection from "./TestConnection.ts";

it.effect("keeps what was made when its lease cannot be deleted", () =>
  Effect.gen(function* () {
    const { connection, calls } = TestConnection.make([
      TestConnection.on(Leases.Create, () => Effect.succeed({})),
      TestConnection.on(Leases.Delete, () =>
        EngineOffline.make({ operation: "create", cause: "restart" }),
      ),
    ]);
    const making = yield* Effect.forkChild(
      withLease(connection, "create", () => Effect.succeed("made")),
    );
    yield* TestClock.adjust("1 second");
    const made = yield* Fiber.join(making);
    assert.strictEqual(made, "made");
    assert.deepStrictEqual(calls, ["Create", "Delete", "Delete", "Delete"]);
  }),
);
