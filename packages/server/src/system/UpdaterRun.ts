/**
 * An update run by the machine, with the steps that `Updater.ts` runs. It takes what `Updater.run`
 * takes and ends as it does, so that both are held to the same scenarios. `alloco update` does
 * not call it yet.
 */
import * as Driver from "@alloco/core/machines/Driver.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { failedAs, failedLogOf, refuse, undecided } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import * as UpdaterMachine from "./UpdaterMachine.ts";
import * as UpdaterStorage from "./UpdaterStorage.ts";
import * as UpdateSteps from "./UpdateSteps.ts";

const { Updater } = UpdaterMachine;
const ID = UpdaterStorage.ID;
type State = Machine.State<typeof Updater>;
type Blocked = Effect.Success<ReturnType<Driver.Driver<typeof Updater, never>["runUntilBlocked"]>>;

/** For how long the copies are tried again when nothing says why they were not made. */
const COPY_SECONDS = 600;
/** The same for one thing the engine is asked to do. */
const ENGINE_SECONDS = 120;
/**
 * A look takes the time a probe gets, also near the deadline: what a deadline cuts is the table's
 * to say, and a look that began before it counts.
 */
const UNHURRIED = Number.POSITIVE_INFINITY;

const updateOf = (state: State): UpdateSteps.Update => ({
  ...state,
  backup: "backup" in state ? state.backup : null,
});

type Failed = { readonly _tag: string; readonly message?: string };

/**
 * What a step that failed says. Where nothing is known to have failed a person has to look, and
 * anything else cannot be done.
 */
const said = <A, E extends Failed, R>(step: string, doing: Effect.Effect<A, E, R>) =>
  doing.pipe(
    failedAs(step),
    Effect.catchTags({
      UpdateStepFailed: (error) =>
        Effect.succeed(
          error.undecided === true
            ? ({ _tag: "Undecided", reason: error.message } as const)
            : ({ _tag: "Refused", reason: error.message } as const),
        ),
    }),
  );

/** The same where both leave the update to a person, or to the rollback. */
const refusing = <A, E extends Failed, R>(step: string, doing: Effect.Effect<A, E, R>) =>
  doing.pipe(
    failedAs(step),
    Effect.catchTags({
      UpdateStepFailed: (error) =>
        Effect.succeed({ _tag: "Refused", reason: error.message } as const),
    }),
  );

type Needs = FileSystem.FileSystem | Path.Path | Host | SelfContainers | HttpClient.HttpClient;

/** Gives each handler the state it is asked in. */
const handlers = (all: Driver.Work<typeof Updater, never, Needs>) => all;

/**
 * The handlers of the update. `first` is the run as the settings on disk give it. A step that
 * changes the settings gives the run to go on with, as it does in `Updater.ts`.
 */
const work = (first: UpdateSteps.Run) => {
  let run = first;
  const failure = (state: State, failed: string) =>
    `check: ${UpdateSteps.startFailure(run, updateOf(state), failed)}`;

  /** One look at the new version. */
  const look = Effect.fnUntraced(function* (state: State) {
    const { missing } = yield* UpdateSteps.probe(
      run,
      UNHURRIED,
      UpdateSteps.notCandidate(updateOf(state)),
    );
    if (missing === undefined) return { _tag: "Ready" } as const;
    const gone = yield* UpdateSteps.exited(run, "candidate");
    return gone === undefined
      ? ({ _tag: "NotReady", seen: missing } as const)
      : ({ _tag: "Gone", seen: failure(state, gone) } as const);
  });

  /**
   * Looks until the new version has answered ready for the settle period without a break, then
   * at its container: one that fell and came up again between two looks was not ready.
   */
  const watch = Effect.fnUntraced(function* (state: State) {
    const update = updateOf(state);
    const settle = state.settleSeconds * 1000;
    let since: number | undefined;
    for (;;) {
      const { at, missing } = yield* UpdateSteps.probe(
        run,
        UNHURRIED,
        UpdateSteps.notCandidate(update),
      );
      if (missing !== undefined) {
        const gone = yield* UpdateSteps.exited(run, "candidate");
        // What is recorded when its time to get ready is over by now.
        const late = failure(state, `after ${state.deadlineSeconds}s, ${missing}`);
        return gone === undefined
          ? ({ _tag: "NotReady", seen: late } as const)
          : ({ _tag: "Gone", seen: failure(state, gone) } as const);
      }
      since ??= at;
      if (at - since >= settle) break;
      yield* Effect.sleep(run.timing.pollEvery);
    }
    const failed = yield* UpdateSteps.restarted(run, update);
    return failed === undefined
      ? ({ _tag: "Stayed" } as const)
      : ({ _tag: "Gone", seen: failure(state, failed) } as const);
  });

  return handlers({
    HandingOver: (state) =>
      refusing(
        "handover",
        UpdateSteps.handOver(run, updateOf(state), (backup) =>
          Effect.succeed({ _tag: "Copied", backup } as const),
        ),
      ),
    Starting: (state) =>
      said(
        "handover",
        Effect.map(UpdateSteps.startCandidate(run, updateOf(state)), (started) => {
          run = started;
          return { _tag: "Started" } as const;
        }),
      ),
    Awaiting: look,
    Judging: (state) =>
      Effect.map(look(state), (answer) =>
        answer._tag === "NotReady"
          ? { ...answer, seen: failure(state, `after ${state.deadlineSeconds}s, ${answer.seen}`) }
          : answer,
      ),
    Settling: (state) =>
      Effect.map(said("check", watch(state)), (answer) =>
        answer._tag === "Refused" ? ({ _tag: "Gone", seen: answer.reason } as const) : answer,
      ),
    Accepted: () => Effect.as(UpdateSteps.keep(run), { _tag: "Kept" } as const),
    Clearing: (state) =>
      UpdateSteps.dropCopy(run, updateOf(state)).pipe(
        Effect.as({ _tag: "Dropped" } as const),
        Effect.catchTags({
          UpdateStepFailed: (error) =>
            Effect.succeed({ _tag: "Undecided", reason: error.message } as const),
        }),
      ),
    RollingBack: (state) =>
      refusing(
        "rollback",
        Effect.as(UpdateSteps.restoreStore(run, updateOf(state)), { _tag: "Restored" } as const),
      ),
    AwaitingPrevious: (state) =>
      refusing(
        "rollback",
        Effect.map(UpdateSteps.startPrevious(run, updateOf(state)), (revived) => {
          run = revived;
          return { _tag: "Started" } as const;
        }),
      ),
    CheckingPrevious: Effect.fnUntraced(function* (state) {
      const update = updateOf(state);
      const { missing } = yield* UpdateSteps.probe(run, UNHURRIED, UpdateSteps.notPrevious(update));
      if (missing === undefined) {
        // The copy it is put back from stays until the rollback is recorded: this may run again.
        const ready = Effect.as(UpdateSteps.restoreBinary(run, update), { _tag: "Ready" } as const);
        return yield* refusing("rollback", ready);
      }
      const gone = yield* UpdateSteps.exited(run, "previous");
      return gone === undefined
        ? ({ _tag: "NotReady", seen: missing } as const)
        : ({ _tag: "Gone", seen: `previous: ${UpdateSteps.previousFailure(run, gone)}` } as const);
    }),
  });
};

/** The state a new update starts in, from what `Updater.ts` would record first. */
const initialOf = (record: UpdateRecord.UpdateRecord, run: UpdateSteps.Run) => {
  const { updateId, kind, from, to, imageId, settingsFile, startedAt } = record;
  return {
    updateId,
    ...(kind === undefined ? {} : { kind }),
    from,
    to,
    imageId,
    settingsFile,
    deadlineSeconds: run.deadlineSeconds,
    settleSeconds: run.settleSeconds,
    copySeconds: COPY_SECONDS,
    engineSeconds: ENGINE_SECONDS,
    startedAt,
    until: startedAt + COPY_SECONDS * 1000,
  } satisfies Machine.Initial<typeof Updater>;
};

/**
 * What this run goes on with, as `Updater.run` decides it: the update that is there, `Unfinished`
 * or `Ended`, or `New` for one to start. An unfinished update is in the way of any other.
 */
const found = Effect.fn("UpdaterRun.found")(function* (
  options: UpdateSteps.RunOptions,
  before: State | undefined,
) {
  const { target } = options;
  if (before !== undefined && !UpdaterMachine.settled(before)) {
    yield* UpdateSteps.refuseElsewhere(options.dataDir, before);
    if (target === undefined || UpdateRecord.sameTarget(before, target)) {
      return { _tag: "Unfinished", before } as const;
    }
    return yield* UpdateSteps.UpdateRefused.make({
      detail: `Update ${before.updateId} to ${before.to.version} is ${UpdaterMachine.stageOf(before)}. Run \`alloco update resume\` to finish it first.`,
    });
  }
  if (before !== undefined && (target === undefined || options.updateId === before.updateId)) {
    return { _tag: "Ended", before } as const;
  }
  if (target !== undefined) return { _tag: "New", target, before } as const;
  return yield* UpdateSteps.UpdateRefused.make({
    detail: "No update in progress. Provide the target image, version and digest to start one.",
  });
});

/** The storage, which says in the log where the update got to at every move. */
const logged = (
  storage: Effect.Success<ReturnType<typeof UpdaterStorage.make>>,
  logger: Logger["Service"],
) => ({
  ...storage,
  apply: (proposal: Driver.Proposal) =>
    Effect.tap(storage.apply(proposal), (applied) =>
      applied
        ? Effect.flatMap(Machine.decode(Updater, proposal.next.state), (state) =>
            logger.emit("update.stage", {
              updateId: state.updateId,
              stage: UpdaterMachine.stageOf(state),
              state: state._tag,
              failure: "failure" in state ? state.failure : null,
            }),
          )
        : Effect.void,
    ),
});

/** How the run ends: with the record of an update that ended, or with what a person has to do. */
const ended = Effect.fn("UpdaterRun.ended")(function* (
  options: UpdateSteps.RunOptions,
  current: UpdateSteps.Run,
  blocked: Blocked,
) {
  if (blocked._tag === "Waiting") {
    const needs = "needs" in blocked.state ? blocked.state.needs : blocked.waits;
    return yield* "failure" in blocked.state
      ? refuse("rollback", needs)
      : undecided("update", needs);
  }
  // Only once the rollback is recorded: until then the previous `alloco` is put back from its copy.
  if (blocked.state._tag === "RolledBack") yield* UpdateSteps.keep(current);
  const record = yield* UpdateRecord.read(options.dataDir);
  return yield* Effect.fromOption(record).pipe(Effect.orDie);
});

export const run = Effect.fn("UpdaterRun.run")(function* (options: UpdateSteps.RunOptions) {
  yield* UpdateSteps.updaterLock(options.dataDir);
  const logger = yield* Logger;
  const storage = yield* UpdaterStorage.make(options.dataDir);
  const stored = yield* storage.read();
  const there = Option.isNone(stored)
    ? undefined
    : yield* Machine.decode(Updater, stored.value.state);
  const going = yield* found(options, there);
  const current = yield* UpdateSteps.runOf(
    options,
    going._tag === "Unfinished" ? going.before.settingsFile : options.settingsFile,
    going._tag === "New" ? undefined : updateOf(going.before),
  );
  const driver = yield* Driver.make(Updater, {
    store: Driver.store(logged(storage, logger)),
    holder: 1,
    work: work(current),
  });
  switch (going._tag) {
    case "Ended": {
      // Its node may have lost what the end of the update gave it: that is put right again.
      yield* UpdateSteps.keep(current);
      if (going.before._tag === "Done") {
        yield* UpdateSteps.dropCopy(current, updateOf(going.before));
      }
      break;
    }
    case "Unfinished": {
      // An updater that starts gives the state it finds its whole time again.
      const { deadlineSeconds } = options;
      yield* driver.send(ID, {
        _tag: "Resume",
        ...(deadlineSeconds === undefined ? {} : { deadlineSeconds }),
      });
      break;
    }
    case "New": {
      const record = yield* UpdateSteps.begin(options, going.target, current.settings);
      yield* UpdaterMachine.begin(driver, ID, initialOf(record, current)).pipe(failedAs("record"));
      if (going.before !== undefined) {
        const fs = yield* FileSystem.FileSystem;
        const log = failedLogOf(current.settings, going.before.updateId);
        yield* Effect.ignore(fs.remove(log, { force: true }));
      }
    }
  }
  const blocked = yield* driver.runUntilBlocked(ID);
  return yield* ended(options, current, blocked);
}, Effect.scoped);
