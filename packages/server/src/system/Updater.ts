/**
 * Swaps the node container to a new release, ending on either a settled candidate or a verified
 * rollback to the previous release.
 *
 * Every node container is constructed solely from `launch.json` and an image ID (`nodeSpec`), so
 * rollback recreates the previous node without relying on the old container still existing.
 * Stages are recorded only after their postcondition is observed (`done` after `/v1/ready` stays
 * healthy for the settle window; `rolled_back` after the previous node answers ready).
 *
 * | stage               | invariant                                                | `alloco update resume` (`run` without a target does the same)          |
 * | ------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------- |
 * | none                | no update recorded                                       | refuses: a target starts one                                           |
 * | `running`, no copy  | old node runs or is removed; only the                    | removes old node, copies store, settings and host binary, continues below |
 * |                     | candidate may boot; no other build wrote the store       |                                                                        |
 * | `running`, copied   | pre-update copies are durable; old node is removed       | starts candidate and waits for settle window -> `done`, else           |
 * |                     |                                                          | transitions to `rolling_back`                                          |
 * | `rolling_back`      | no node may boot; candidate may have modified the store  | removes candidate, restores copies under `store.lock` ->                 |
 * |                     |                                                          | `awaiting_previous`                                                    |
 * | `awaiting_previous` | store holds pre-update copy; only recreated previous     | recreates/starts previous node (pulling image if pruned), waits for    |
 * |                     | node may boot                                            | ready -> `rolled_back`, else stays here and fails                      |
 * | `done`              | candidate stayed ready for the settle period             | removes database copy; succeeds                                        |
 * | `rolled_back`       | previous node answered ready at `updatedAt`              | fails                                                                  |
 */
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { failedAs, failedLogOf, monotonicMillis, type ReadyAnswer, refuse } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import * as UpdateSteps from "./UpdateSteps.ts";

export type { RunOptions, Target } from "./UpdateSteps.ts";

type Record = UpdateRecord.UpdateRecord;
type Run = UpdateSteps.Run;

const advance = Effect.fn("Updater.advance")(function* (run: Run, next: Record) {
  const stamped: Record = { ...next, updatedAt: yield* Clock.currentTimeMillis };
  yield* UpdateRecord.write(run.dataDir, stamped);
  const logger = yield* Logger;
  yield* logger.emit("update.stage", {
    updateId: stamped.updateId,
    stage: stamped.stage,
    failure: stamped.failure,
  });
  return stamped;
});

const awaitReady = Effect.fn("Updater.awaitReady")(function* (
  run: Run,
  role: UpdateRecord.Role,
  settleSeconds: number,
  wrong: (answer: ReadyAnswer) => string | undefined,
) {
  const deadline = (yield* monotonicMillis) + run.deadlineSeconds * 1000;
  const settle = settleSeconds * 1000;
  const endOf = (readySince: number | undefined) =>
    readySince === undefined ? deadline : Math.max(deadline, readySince + settle);
  let seen = "it never answered";
  let readySince: number | undefined;
  // oxlint-disable-next-line alloco/no-span-around-loop -- ends at its deadline, a few minutes at most.
  for (;;) {
    const within = Math.max(endOf(readySince) - (yield* monotonicMillis), 1000);
    const { at, missing } = yield* UpdateSteps.probe(run, within, wrong);
    if (missing === undefined) {
      readySince ??= at;
      if (at - readySince >= settle) return undefined;
    } else {
      readySince = undefined;
      seen = missing;
      const gone = yield* UpdateSteps.exited(run, role);
      if (gone !== undefined) return gone;
    }
    if (at >= endOf(readySince)) {
      return readySince === undefined
        ? `after ${run.deadlineSeconds}s, ${seen}`
        : `it was ready, but not for ${settleSeconds}s in a row`;
    }
    yield* Effect.sleep(run.timing.pollEvery);
  }
});

const check = Effect.fn("Updater.check")(function* (run: Run, record: Record) {
  const unready = yield* awaitReady(
    run,
    "candidate",
    run.settleSeconds,
    UpdateSteps.notCandidate(record),
  );
  const failed = unready ?? (yield* UpdateSteps.restarted(run, record));
  if (failed === undefined) return;
  return yield* refuse("check", UpdateSteps.startFailure(run, record, failed));
});

/** Only called once `record` is on disk: that the copy is gone tells the node so. */
const clear = Effect.fn("Updater.clear")(function* (run: Run, record: Record) {
  yield* UpdateSteps.keep(run);
  if (record.stage !== "done") return;
  yield* UpdateSteps.dropCopy(run, record);
});

const startAndCheck = Effect.fn("Updater.startAndCheck")(function* (before: Run, record: Record) {
  const run = yield* UpdateSteps.startCandidate(before, record);
  yield* check(run, record);
  const done = yield* advance(run, { ...record, stage: "done" }).pipe(failedAs("done"));
  yield* clear(run, done);
  return done;
});

const revive = Effect.fn("Updater.revive")(function* (run: Run, record: Record) {
  const revived = yield* UpdateSteps.startPrevious(run, record);
  const failed = yield* awaitReady(revived, "previous", 0, UpdateSteps.notPrevious(record));
  if (failed !== undefined) {
    return yield* refuse("previous", UpdateSteps.previousFailure(revived, failed));
  }
  yield* UpdateSteps.restoreBinary(run, record);
  const rolledBack = yield* advance(run, { ...record, stage: "rolled_back" });
  yield* clear(run, rolledBack);
  return rolledBack;
});

const restore = Effect.fn("Updater.restore")(function* (run: Run, record: Record) {
  yield* UpdateSteps.restoreStore(run, record);
  return yield* advance(run, { ...record, stage: "awaiting_previous" });
});

const rollBack = Effect.fn("Updater.rollBack")(function* (run: Run, record: Record) {
  const awaiting = record.stage === "awaiting_previous" ? record : yield* restore(run, record);
  return yield* revive(run, awaiting);
}, failedAs("rollback"));

const proceed = Effect.fn("Updater.proceed")(function* (run: Run, record: Record) {
  return yield* Effect.gen(function* () {
    const copied =
      record.backup === null
        ? yield* UpdateSteps.handOver(run, record, (backup) => advance(run, { ...record, backup }))
        : record;
    return yield* startAndCheck(run, copied);
  }).pipe(
    failedAs("handover"),
    Effect.catchTags({
      UpdateStepFailed: (error) =>
        Effect.gen(function* () {
          if (error.undecided === true) return yield* error;
          // A write that failed may still have replaced the record: `backup` is set, or it is done.
          const onDisk = yield* UpdateRecord.read(run.dataDir);
          const current = Option.getOrElse(onDisk, () => record);
          if (UpdateRecord.isFinal(current.stage)) {
            // Whoever read it uses the node by now: rolling back would undo their changes.
            return yield* refuse(
              "done",
              `${current.to.version} runs, but the disk may lose the record of it: ${error.detail}. ${UpdateRecord.DISK_ADVICE}`,
            );
          }
          const rolling = yield* advance(run, {
            ...current,
            stage: "rolling_back",
            failure: current.failure ?? error.message,
          });
          return yield* rollBack(run, rolling);
        }).pipe(failedAs("rollback")),
    }),
  );
});

const forward = Effect.fn("Updater.forward")(function* (run: Run, record: Record) {
  // The run that wrote it may have ended before the disk confirmed it. Written anew, as an fsync
  // alone can succeed after one that failed, with the record still lost.
  yield* UpdateRecord.write(run.dataDir, record).pipe(failedAs("record"));
  switch (record.stage) {
    case "running":
      return yield* proceed(run, record);
    case "rolling_back":
    case "awaiting_previous":
      return yield* rollBack(run, record);
    case "done":
    case "rolled_back":
      yield* clear(run, record);
      return record;
  }
});

export const run = Effect.fn("Updater.run")(function* (options: UpdateSteps.RunOptions) {
  yield* UpdateSteps.updaterLock(options.dataDir);
  const found = yield* UpdateRecord.read(options.dataDir);
  if (Option.isSome(found)) {
    const record = found.value;
    if (!UpdateRecord.isFinal(record.stage)) {
      yield* UpdateSteps.refuseElsewhere(options.dataDir, record);
      const current = yield* UpdateSteps.runOf(options, record.settingsFile, record);
      if (options.target !== undefined && !UpdateRecord.sameTarget(record, options.target)) {
        return yield* UpdateSteps.UpdateRefused.make({
          detail: `Update ${record.updateId} to ${record.to.version} is ${record.stage}. Run \`alloco update resume\` to finish it first.`,
        });
      }
      return yield* forward(current, record);
    }
    // A new update leaves it alone: its own settings have not been checked yet.
    if (options.target === undefined || options.updateId === record.updateId) {
      const current = yield* UpdateSteps.runOf(options, options.settingsFile, record);
      return yield* forward(current, record);
    }
  }
  if (options.target === undefined) {
    return yield* UpdateSteps.UpdateRefused.make({
      detail: "No update in progress. Provide the target image, version and digest to start one.",
    });
  }
  const current = yield* UpdateSteps.runOf(options, options.settingsFile);
  const record = yield* UpdateSteps.begin(options, options.target, current.settings);
  const running = yield* advance(current, record).pipe(failedAs("record"));
  if (Option.isSome(found)) {
    const fs = yield* FileSystem.FileSystem;
    const log = failedLogOf(current.settings, found.value.updateId);
    yield* Effect.ignore(fs.remove(log, { force: true }));
  }
  return yield* proceed(current, running);
}, Effect.scoped);
