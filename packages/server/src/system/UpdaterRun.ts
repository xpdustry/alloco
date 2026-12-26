/**
 * An update run by the machine, with the steps that `Updater.ts` runs. It takes what `Updater.run`
 * takes and ends as it does, so that both are held to the same scenarios. `alloco update` does
 * not call it yet.
 */
import * as Driver from "@alloco/core/machines/Driver.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import {
  EngineError,
  type EngineFailure,
  EngineOffline,
} from "@alloco/runtime/engine/EngineErrors.ts";
import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { compareVersions } from "./Releases.ts";
import { parseVersion } from "./ReleaseVersion.ts";
import { failedAs, failedLogOf, refuse, undecided } from "./UpdateParts.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import * as UpdaterMachine from "./UpdaterMachine.ts";
import * as UpdaterStorage from "./UpdaterStorage.ts";
import * as UpdateSteps from "./UpdateSteps.ts";

const { Updater } = UpdaterMachine;
const ID = UpdaterStorage.ID;
type State = Machine.State<typeof Updater>;

/** For how long the copies are tried again when nothing says why they were not made. */
const COPY_SECONDS = 600;
/** The same for one thing the engine is asked to do. */
const ENGINE_SECONDS = 120;
/**
 * A look takes the time a probe gets, also near the deadline: what a deadline cuts is the table's
 * to say, and a look that began before it counts.
 */
const UNHURRIED = Number.POSITIVE_INFINITY;
/** What one call of the engine gets, and a pull: its client has no limit of its own. */
const ENGINE_CALL = Duration.seconds(30);
const PULL = Duration.minutes(10);
/**
 * The last release whose node takes changes as soon as the update says `done`, also while the
 * copies are there. That is before the driver has confirmed the record, so a power cut can bring
 * the update back to where it rolls the store back, and the changes with it.
 */
const TAKES_CHANGES_EARLY = "2026.12.14";

const updateOf = (state: State): UpdateSteps.Update => ({
  ...state,
  backup: "backup" in state ? state.backup : null,
});

const isOffline = Schema.is(EngineOffline);

/** The engine with a limit on each call the steps make, far below the limit of a question. */
export const bounded = (engine: SelfContainers["Service"]): SelfContainers["Service"] => {
  const within =
    (operation: string, limit = ENGINE_CALL) =>
    <A>(call: Effect.Effect<A, EngineFailure>) =>
      Effect.timeoutOrElse(call, {
        duration: limit,
        orElse: () =>
          Effect.fail(
            EngineError.make({
              operation,
              detail: `containerd did not answer within ${Duration.format(limit)}`,
            }),
          ),
      });
  /**
   * A container that is made or started without an answer may run: a step that failed would roll
   * it back. So the handler ends here, and the driver takes that for unknown and asks again.
   */
  const orUnknown =
    (operation: string) =>
    <A>(call: Effect.Effect<A, EngineFailure>) =>
      call.pipe(
        Effect.timeoutOrElse({
          duration: ENGINE_CALL,
          orElse: () => Effect.fail(EngineOffline.make({ operation, cause: "no answer in time" })),
        }),
        Effect.catchTags({ EngineOffline: (error) => Effect.die(error) }),
      );
  return {
    ...engine,
    // The host's `alloco` is copied again on each try to start: the version may run by then.
    withImageFile: (image, file, use) =>
      engine.withImageFile(image, file, use).pipe(Effect.catchIf(isOffline, Effect.die)),
    pullImage: (ref) => engine.pullImage(ref).pipe(within("pullImage", PULL)),
    inspect: (ref) => engine.inspect(ref).pipe(within("inspect")),
    inspectImage: (ref) => engine.inspectImage(ref).pipe(within("inspectImage")),
    create: (spec) => engine.create(spec).pipe(orUnknown("create")),
    start: (id) => engine.start(id).pipe(orUnknown("start")),
    stop: (id, options) =>
      engine
        .stop(id, options)
        .pipe(within("stop", Duration.sum(ENGINE_CALL, Duration.seconds(options.timeoutSeconds)))),
    remove: (id, options) => engine.remove(id, options).pipe(within("remove")),
    setRestartPolicy: (id, policy) =>
      engine.setRestartPolicy(id, policy).pipe(within("setRestartPolicy")),
  };
};

/** A look that found nothing out. The driver makes `Unknown` of it. */
class Unseen extends Schema.TaggedError<Unseen>()("UpdateUnseen", {}) {
  override get message() {
    return "Neither the node nor the engine answered.";
  }
}

type Failed = { readonly _tag: string; readonly message?: string };

/**
 * The answer of a step that failed: `unsure` where nothing is known to have failed, which leaves
 * the update to a person, and `failed` for anything else.
 */
const told = <A, E extends Failed, R, const U extends string, const F extends string>(
  step: string,
  doing: Effect.Effect<A, E, R>,
  unsure: U,
  failed: F,
) =>
  doing.pipe(
    failedAs(step),
    Effect.catchTags({
      UpdateStepFailed: (error) =>
        Effect.succeed(
          error.undecided === true
            ? ({ _tag: unsure, reason: error.message } as const)
            : ({ _tag: failed, reason: error.message } as const),
        ),
    }),
  );

/**
 * What the end of an update leaves behind goes: the copy of the previous `alloco`, and after an
 * accepted one the copies of the store. Only for a state the driver has confirmed, which it has
 * before it asks a handler and before `runUntilBlocked` returns.
 */
const clear = (run: UpdateSteps.Run, state: State) =>
  Effect.andThen(
    UpdateSteps.keep(run),
    UpdaterMachine.isAccepted(state) ? UpdateSteps.dropCopy(run, updateOf(state)) : Effect.void,
  );

type Needs = FileSystem.FileSystem | Path.Path | Host | SelfContainers | HttpClient.HttpClient;

/** Gives each handler the state it is asked in. */
const handlers = (all: Driver.Work<typeof Updater, Unseen, Needs>) => all;

/**
 * The handlers of the update. `first` is the run as the settings on disk give it. A step that
 * changes the settings gives the run to go on with, as it does in `Updater.ts`.
 */
const work = (first: UpdateSteps.Run) => {
  let run = first;
  const failure = (state: State, failed: string) =>
    `check: ${UpdateSteps.startFailure(run, updateOf(state), failed)}`;

  /** What a node that is not ready is, by its container. `seen` is what is said of one that runs. */
  const unready = Effect.fnUntraced(function* (
    role: UpdateRecord.Role,
    answered: boolean,
    seen: string,
    gone: (failed: string) => string,
  ) {
    const container = yield* UpdateSteps.inspected(run, role);
    if (!container.known && !answered) return yield* Unseen.make({});
    return container.known && container.gone !== undefined
      ? ({ _tag: "Gone", seen: gone(container.gone) } as const)
      : ({ _tag: "NotReady", seen } as const);
  });

  /** One look at the new version. `late` is what is said of one that is not ready. */
  const look = Effect.fnUntraced(function* (
    state: State,
    late: (missing: string) => string = (missing) => missing,
  ) {
    const { at, missing, answered } = yield* UpdateSteps.probe(
      run,
      UNHURRIED,
      UpdateSteps.notCandidate(updateOf(state)),
    );
    if (missing === undefined) return { _tag: "Ready", at } as const;
    return yield* unready("candidate", answered, late(missing), (gone) => failure(state, gone));
  });

  /** What is recorded of a new version whose time to get ready is over. */
  const overdue = (state: State) => (missing: string) =>
    failure(state, `after ${state.deadlineSeconds}s, ${missing}`);

  /**
   * Looks until the new version has answered ready for the settle period without a break, then
   * at its container: one that fell and came up again between two looks was not ready.
   */
  const watch = Effect.fnUntraced(function* (state: State) {
    const settle = state.settleSeconds * 1000;
    let since: number | undefined;
    for (;;) {
      const seen = yield* look(state, overdue(state));
      if (seen._tag !== "Ready") return seen;
      since ??= seen.at;
      if (seen.at - since >= settle) break;
      yield* Effect.sleep(run.timing.pollEvery);
    }
    const failed = yield* UpdateSteps.restarted(run, updateOf(state));
    return failed === undefined
      ? ({ _tag: "Stayed" } as const)
      : ({ _tag: "Gone", seen: failure(state, failed) } as const);
  });

  const recorded = () => Effect.succeed({ _tag: "Recorded" } as const);

  return handlers({
    Accepted: recorded,
    Returned: recorded,
    HandingOver: (state) =>
      told(
        "handover",
        UpdateSteps.handOver(run, updateOf(state), (backup) =>
          Effect.succeed({ _tag: "Copied", backup } as const),
        ),
        "Refused",
        "Refused",
      ),
    Starting: (state) =>
      told(
        "handover",
        Effect.map(UpdateSteps.startCandidate(run, updateOf(state)), (started) => {
          run = started;
          return { _tag: "Started" } as const;
        }),
        "Undecided",
        "Refused",
      ),
    Awaiting: (state) => look(state),
    Judging: (state) => look(state, overdue(state)),
    Settling: (state) =>
      Effect.catchTags(watch(state), {
        UpdateStepFailed: (error) =>
          Effect.succeed(
            error.undecided === true
              ? ({ _tag: "Undecided", reason: error.message } as const)
              : ({ _tag: "Gone", seen: error.message } as const),
          ),
      }),
    Clearing: (state) =>
      told(
        "done",
        Effect.as(clear(run, state), { _tag: "Dropped" } as const),
        "Undecided",
        "Undecided",
      ),
    RollingBack: (state) =>
      told(
        "rollback",
        Effect.as(UpdateSteps.restoreStore(run, updateOf(state)), { _tag: "Restored" } as const),
        "Refused",
        "Refused",
      ),
    AwaitingPrevious: (state) =>
      told(
        "rollback",
        Effect.map(UpdateSteps.startPrevious(run, updateOf(state)), (revived) => {
          run = revived;
          return { _tag: "Started" } as const;
        }),
        "Refused",
        "Refused",
      ),
    CheckingPrevious: Effect.fnUntraced(function* (state) {
      const update = updateOf(state);
      const { missing, answered } = yield* UpdateSteps.probe(
        run,
        UNHURRIED,
        UpdateSteps.notPrevious(update),
      );
      if (missing === undefined) {
        // The copy it is put back from stays until the rollback is recorded: this may run again.
        const ready = Effect.as(UpdateSteps.restoreBinary(run, update), { _tag: "Ready" } as const);
        return yield* told("rollback", ready, "Refused", "Refused");
      }
      return yield* unready(
        "previous",
        answered,
        missing,
        (gone) => `previous: ${UpdateSteps.previousFailure(run, gone)}`,
      );
    }),
  });
};

/** The state a new update starts in, from `at` on the driver's clock: all its times count from it. */
const initialOf = (record: UpdateRecord.UpdateRecord, run: UpdateSteps.Run, at: number) => {
  const { updateId, kind, from, to, imageId, settingsFile } = record;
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
    startedAt: at,
    until: at + COPY_SECONDS * 1000,
  } satisfies Machine.Initial<typeof Updater>;
};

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

const driving = (storage: ReturnType<typeof logged>, current: UpdateSteps.Run) =>
  Driver.make(Updater, { store: Driver.store(storage), holder: 1, work: work(current) });

/**
 * Runs the stored update to its end and returns its record, or fails with what a person has to
 * do. The driver has confirmed the record of the end by then: only now `clear` runs for it.
 */
const finish = Effect.fn("UpdaterRun.finish")(function* (
  options: UpdateSteps.RunOptions,
  driver: Effect.Success<ReturnType<typeof driving>>,
  current: UpdateSteps.Run,
) {
  const engine = Effect.provideServiceEffect(SelfContainers, Effect.map(SelfContainers, bounded));
  const blocked = yield* driver.runUntilBlocked(ID).pipe(engine);
  if (blocked._tag === "Waiting") {
    const needs = "needs" in blocked.state ? blocked.state.needs : blocked.waits;
    return yield* "failure" in blocked.state
      ? refuse("rollback", needs)
      : undecided("update", needs);
  }
  yield* clear(current, blocked.state).pipe(engine);
  const record = yield* UpdateRecord.read(options.dataDir);
  return yield* Effect.fromOption(record).pipe(Effect.orDie);
});

/**
 * Goes on with the stored update when this run is about it, as `Updater.run` decides: one that
 * has not ended, which is in the way of any other, or one that ended and is asked for again by
 * its ID. Gives its record, or nothing when the update that was asked for is still to start: an
 * accepted update only had its copies to remove.
 */
const goOn = Effect.fn("UpdaterRun.goOn")(function* (
  options: UpdateSteps.RunOptions,
  storage: ReturnType<typeof logged>,
  before: State,
) {
  const { target, deadlineSeconds } = options;
  const open = !UpdaterMachine.settled(before);
  const asked = target === undefined || options.updateId === before.updateId;
  if (!open && !asked) return undefined;
  if (open) yield* UpdateSteps.refuseElsewhere(options.dataDir, before);
  const current = yield* UpdateSteps.runOf(
    options,
    open ? before.settingsFile : options.settingsFile,
    updateOf(before),
  );
  const accepted = UpdaterMachine.isAccepted(before);
  if (open && !accepted && target !== undefined && !UpdateRecord.sameTarget(before, target)) {
    return yield* UpdateSteps.UpdateRefused.make({
      detail: `Update ${before.updateId} to ${before.to.version} is ${UpdaterMachine.stageOf(before)}. Run \`alloco update resume\` to finish it first.`,
    });
  }
  const driver = yield* driving(storage, current);
  if (open) {
    // An updater that starts gives the state it finds its whole time again.
    yield* driver.send(ID, {
      _tag: "Resume",
      ...(deadlineSeconds === undefined ? {} : { deadlineSeconds }),
    });
  }
  const record = yield* finish(options, driver, current);
  return asked || !accepted ? record : undefined;
});

/** Whether a node of release `version` takes changes before the end of its update is confirmed. */
const takesChangesEarly = (version: string) => {
  const parsed = parseVersion(version);
  // A build without a release version is one of this checkout, or of a later one.
  if (parsed === undefined || parsed.year === 0) return false;
  return (compareVersions(version, TAKES_CHANGES_EARLY) ?? 1) <= 0;
};

export const run = Effect.fn("UpdaterRun.run")(function* (options: UpdateSteps.RunOptions) {
  yield* UpdateSteps.updaterLock(options.dataDir);
  const logger = yield* Logger;
  const storage = yield* Effect.map(UpdaterStorage.make(options.dataDir), (files) =>
    logged(files, logger),
  );
  const stored = yield* storage.read();
  const before = Option.isNone(stored)
    ? undefined
    : yield* Machine.decode(Updater, stored.value.state);
  if (before !== undefined) {
    const record = yield* goOn(options, storage, before);
    if (record !== undefined) return record;
  }
  const { target } = options;
  if (target === undefined) {
    return yield* UpdateSteps.UpdateRefused.make({
      detail: "No update in progress. Provide the target image, version and digest to start one.",
    });
  }
  if (takesChangesEarly(target.version)) {
    return yield* UpdateSteps.UpdateRefused.make({
      detail: `This updater does not start release ${target.version}. Releases up to ${TAKES_CHANGES_EARLY} take changes before the end of an update is safe on disk, and a power cut then loses them. It was not started. Choose a release after ${TAKES_CHANGES_EARLY}.`,
    });
  }
  const current = yield* UpdateSteps.runOf(options, options.settingsFile);
  const driver = yield* driving(storage, current);
  const record = yield* UpdateSteps.begin(options, target, current.settings);
  const at = yield* driver.now;
  yield* UpdaterMachine.begin(driver, ID, initialOf(record, current, at)).pipe(failedAs("record"));
  if (before !== undefined) {
    const fs = yield* FileSystem.FileSystem;
    const log = failedLogOf(current.settings, before.updateId);
    yield* Effect.ignore(fs.remove(log, { force: true }));
  }
  return yield* finish(options, driver, current);
}, Effect.scoped);
