import type { Lifecycle, Save } from "@alloco/contract/recipe-format";
import type { ActiveRun, ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

class RecipeSaveFailed extends Schema.TaggedError<RecipeSaveFailed>()("RecipeSaveFailed", {
  unitId: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.unitId} did not confirm its save: ${this.reason}`;
  }
}

type Broker = ConsoleBroker["Service"];

/** Sends the save command and waits for its done line, `timeoutMs` at most for both. */
export const save = Effect.fn("RecipeSave.save")(function* (
  broker: Broker,
  unitId: string,
  { command, doneLine, timeoutMs }: Save,
  run: ActiveRun,
  firstSeq = broker.runLines(unitId, run.containerId, run.generation)?.firstSeq,
) {
  const failed = (reason: string) => RecipeSaveFailed.make({ unitId, reason });
  const atMost = Duration.millis(timeoutMs);
  let uncertain: string | undefined;
  const before = Effect.gen(function* () {
    if (firstSeq !== undefined) {
      const previous = yield* Effect.result(
        broker.lastMatching(unitId, firstSeq, (line) =>
          line.stream === "stdin" ? line.text === command : line.text.includes(doneLine),
        ),
      );
      if (Result.isFailure(previous)) uncertain = "could not read earlier saves from the console";
      else if (previous.success?.stream === "stdin")
        uncertain = "the confirmation could be for an earlier save";
    }
    return () => Effect.void;
  });
  yield* broker.write(unitId, command, before, run).pipe(
    Effect.flatMap((afterSeq) => broker.waitForLine(unitId, doneLine, { timeoutMs, afterSeq })),
    Effect.mapError((error) => failed(error.message)),
    Effect.timeoutOrElse({
      duration: atMost,
      orElse: () =>
        Effect.fail(failed(`it did not print "${doneLine}" within ${Duration.format(atMost)}`)),
    }),
  );
  const active = yield* broker.active(unitId);
  const isSameRun = Option.exists(
    active,
    ({ containerId, generation }) =>
      containerId === run.containerId && generation === run.generation,
  );
  if (!isSameRun) return yield* failed("the server changed runs while saving");
  if (uncertain !== undefined) return yield* failed(uncertain);
});

/** Reports a failed save once the server has received its stop commands. */
export const saveAndStop = Effect.fn("RecipeSave.saveAndStop")(function* (
  broker: Broker,
  unitId: string,
  lifecycle: Lifecycle,
  run: ActiveRun,
) {
  const saved = yield* lifecycle.save === undefined
    ? Effect.succeed(Result.void)
    : Effect.result(save(broker, unitId, lifecycle.save, run));
  for (const command of lifecycle.stop) yield* broker.write(unitId, command, undefined, run);
  yield* Effect.fromResult(saved);
});
