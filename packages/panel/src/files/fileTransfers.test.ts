import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { CANCELLED } from "./fileProblem.ts";
import { FileTransfers } from "./fileTransfers.ts";

const unitId = Ids.UnitId.make("unt_3rjwbb");

const current = Effect.flatMap(FileTransfers, ({ changes }) => Stream.runHead(changes(unitId)));

layer(FileTransfers.layer, { buildPerTest: true })("FileTransfers", (it) => {
  it.effect("stops the running transfer when told to, and clears the bar", () =>
    Effect.gen(function* () {
      const transfers = yield* FileTransfers;
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const running = yield* transfers
        .run({ unitId, label: "Uploading", cancellable: true }, (report) =>
          report("Uploading a.jar", 0.5).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
          ),
        )
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      const uploading = yield* current;
      assert.deepInclude(uploading, {
        value: { label: "Uploading a.jar", fraction: 0.5, cancellable: true },
      });
      yield* transfers.cancel(unitId);
      const problem = yield* Fiber.join(running);
      assert.strictEqual(problem.code, CANCELLED);
      yield* Deferred.await(stopped);
      const cleared = yield* current;
      assert.deepInclude(cleared, { value: null });
    }),
  );
});
