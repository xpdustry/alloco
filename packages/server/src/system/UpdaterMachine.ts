/**
 * The update of the node container as a machine: what `Updater.ts` does by hand today. It starts
 * once the update was checked and may stop the old node, and ends on a new version that stayed
 * ready, or on the previous one with the store as it was. Where it cannot go on by itself it
 * waits for a person, and says what they have to do.
 */
import type * as Driver from "@alloco/core/machines/Driver.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as UpdateRecord from "./UpdateRecord.ts";

const { from, to, imageId, settingsFile, kind } = UpdateRecord.UpdateRecord.fields;

const update = {
  updateId: Schema.NonEmptyString,
  kind,
  from,
  to,
  imageId,
  settingsFile,
  /** Seconds a node has to answer ready: the new version, and the previous one after a rollback. */
  deadlineSeconds: Schema.Int,
  /** Seconds the new version must stay ready, look after look. */
  settleSeconds: Schema.Int,
  /** Seconds for copying the store, and for putting the copies back. */
  copySeconds: Schema.Int,
  /** Seconds for one thing the engine is asked to do. */
  engineSeconds: Schema.Int,
  startedAt: Schema.Int,
};
const copies = Schema.Struct({
  database: Schema.String,
  settings: Schema.String,
  binary: Schema.String.pipe(Schema.optionalKey),
});
const until = { until: Schema.Int };
const copied = { ...update, backup: copies };
const working = { ...copied, ...until };
const undone = { ...update, backup: Schema.NullOr(copies), failure: Schema.String };
const failed = { ...undone, ...until };
const reason = { reason: Schema.String };
const seen = { seen: Schema.String };

/**
 * The limit of one call that copies, or waits for the engine: longer than any of them takes, and
 * the handlers put a shorter one on each thing they wait for. A state's `until` is another
 * matter: for how long the call is made again when it gave no answer.
 */
const DOING = { within: "30 minutes" } as const;

/** `Refused`: it cannot be done. The old node may be stopped by then, so the update rolls back. */
const handOver = Machine.question(
  "handOver",
  { Copied: { backup: copies }, Refused: reason },
  DOING,
);
/**
 * `Undecided`, here and below: nothing is known to have failed, and the one who asks cannot find
 * out. A person has to look.
 */
const startCandidate = Machine.question(
  "startCandidate",
  { Started: {}, Refused: reason, Undecided: reason },
  DOING,
);
/**
 * `Gone`: its container exited, restarted or is missing. `NotReady`: it runs, and says that it is
 * not ready or does not answer. No answer of the engine is neither: that is `Unknown`.
 */
const candidate = Machine.question(
  "candidate",
  { Ready: {}, NotReady: seen, Gone: seen },
  { within: "1 minute" },
);
/**
 * Watches the new version for the settle period, on a clock that does not go back. The watch is
 * not stored: after a restart of the updater it starts again.
 */
const stayedReady = Machine.question(
  "stayedReady",
  { Stayed: {}, NotReady: seen, Gone: seen, Undecided: reason },
  DOING,
);
const dropCopies = Machine.question("dropCopies", { Dropped: {}, Undecided: reason }, DOING);
/** Removes the new version first, then puts the copies back. */
const restoreStore = Machine.question("restoreStore", { Restored: {}, Refused: reason }, DOING);
const startPrevious = Machine.question("startPrevious", { Started: {}, Refused: reason }, DOING);
/**
 * `Ready` once the host's `alloco` of before the update is back too, which is a copy as the
 * others. `Refused`: the node is ready, and that copy cannot be put back.
 */
const previous = Machine.question(
  "previous",
  { Ready: {}, NotReady: seen, Gone: seen, Refused: reason },
  DOING,
);

/**
 * Asked in a state that only has to be on disk before the next is shown. The driver confirms a
 * record before it asks, so any answer says that it is.
 */
const recorded = Machine.question("recorded", { Recorded: {} });

const over = { stay: "The update has ended." } as const;
const again = "Then run `alloco update resume`.";
/** What is said of a node no look has reached yet. */
const NEVER = "it never answered";

type Budgets = {
  readonly deadlineSeconds: number;
  readonly settleSeconds: number;
  readonly copySeconds: number;
  readonly engineSeconds: number;
};
type At = { readonly at: number };
/** A person who resumes may give the nodes another time to answer ready. */
type Resumed = At & { readonly deadlineSeconds?: number };

const by = (seconds: number, event: At) => event.at + seconds * 1000;
const engine = (state: Budgets, event: At) => by(state.engineSeconds, event);
const copying = (state: Budgets, event: At) => by(state.copySeconds, event);
const ready = (state: Budgets, event: At) => by(state.deadlineSeconds, event);
/**
 * Staying ready has a limit of its own: the time left to get ready, in which the watch may start
 * again, then the settle period and what the engine gets to answer.
 */
const settling = (state: Budgets, event: At, readyBy: number) =>
  by(state.settleSeconds + state.engineSeconds, { at: Math.max(readyBy, event.at) });
/**
 * For how long a state has asked by the time of `event`: the time it had, and what its last call
 * took beyond it. A call that is out is not cut at the state's deadline.
 */
const asked = (seconds: number, state: { readonly until: number }, event: At) =>
  `${seconds + Math.ceil((event.at - state.until) / 1000)}s`;

const resumed = <S extends Budgets>(state: S, event: Resumed) => ({
  ...state,
  deadlineSeconds: event.deadlineSeconds ?? state.deadlineSeconds,
});

/**
 * A state for an updater that starts: its question gets its whole time again. Every `Resume`
 * gives these.
 */
const anew = {
  engine: <S extends Budgets>(state: S, event: Resumed) => ({
    ...resumed(state, event),
    until: engine(state, event),
  }),
  copying: <S extends Budgets>(state: S, event: Resumed) => ({
    ...resumed(state, event),
    until: copying(state, event),
  }),
  ready: <S extends Budgets>(state: S, event: Resumed) => {
    const next = resumed(state, event);
    return { ...next, until: ready(next, event) };
  },
  settling: <S extends Budgets>(state: S, event: Resumed) => {
    const next = resumed(state, event);
    const readyBy = ready(next, event);
    return { ...next, readyBy, until: settling(next, event, readyBy) };
  },
};

/** Whether the new version was accepted: nothing rolls the store back from here. */
export const isAccepted = (state: { readonly _tag: string; readonly back?: string }) =>
  state._tag === "Accepted" ||
  state._tag === "Clearing" ||
  state._tag === "Done" ||
  (state._tag === "Paused" && state.back === "Clearing");

/**
 * Which node may open the store while the update is in `state`. Once the new version is accepted
 * or the update has ended, a node of a later start or install may: `any`. After a rollback, any
 * but the version that failed.
 */
export const mayBoot = (state: Machine.State<typeof Updater>) => {
  switch (state._tag) {
    case "HandingOver":
    case "Starting":
    case "Awaiting":
    case "Judging":
    case "Settling":
    case "Accepted":
      return "candidate";
    case "Paused":
      return isAccepted(state) ? "any" : "candidate";
    case "Clearing":
    case "Done":
      return "any";
    case "RollingBack":
      return "none";
    case "AwaitingPrevious":
    case "CheckingPrevious":
    case "Returned":
      return "previous";
    case "Stuck":
      return state.back === "RollingBack" ? "none" : "previous";
    case "RolledBack":
      return "any but the candidate";
  }
};

/** Whether nothing can change the store behind the node any more: only then it takes changes. */
export const settled = (state: Machine.State<typeof Updater>) =>
  state._tag === "Done" || state._tag === "RolledBack";

export const Updater = Machine.define({
  id: "Updater",
  version: 1,
  initial: "HandingOver",
  states: {
    HandingOver: {
      data: { ...update, ...until },
      about: "The old node may be stopped. No other version has opened the store.",
      asks: handOver,
      until: "until",
    },
    Starting: {
      data: working,
      about: "The copies of the store and the settings are durable. The old node is stopped.",
      asks: startCandidate,
      until: "until",
    },
    Awaiting: {
      data: working,
      about: "The new version was started and may have changed the store. It has not said ready.",
      asks: candidate,
      until: "until",
    },
    Judging: {
      data: working,
      about:
        "The time of the new version is over. One more look decides, and nothing seen before it.",
      asks: candidate,
      until: "until",
    },
    Settling: {
      data: { ...working, readyBy: Schema.Int },
      about: "The new version said ready, and has to stay so for the settle period.",
      asks: stayedReady,
      until: "until",
    },
    Accepted: {
      data: copied,
      about:
        "The new version stayed ready, and nothing rolls it back. A release before this one removes the copies as soon as it reads `done`: that comes once this is on disk.",
      asks: recorded,
    },
    Clearing: {
      data: working,
      about:
        "The new version stayed ready. Nothing rolls the store back any more, and it takes no changes while the copies exist.",
      asks: dropCopies,
      until: "until",
    },
    Paused: {
      data: {
        ...copied,
        needs: Schema.String,
        back: Schema.Literals(["Starting", "Awaiting", "Settling", "Clearing"]),
      },
      about: "The update cannot go on by itself. Nothing says that the new version failed.",
      waits: "a person does what `needs` says, then runs `alloco update resume`",
    },
    RollingBack: {
      data: failed,
      about: "No node may open the store. The new version may have changed it.",
      asks: restoreStore,
      until: "until",
    },
    AwaitingPrevious: {
      data: failed,
      about: "The store is the copy from before the update. Only the previous version may open it.",
      asks: startPrevious,
      until: "until",
    },
    CheckingPrevious: {
      data: { ...failed, ...seen },
      about: "The previous version was started on the store from before the update.",
      asks: previous,
      until: "until",
    },
    Returned: {
      data: undone,
      about:
        "The previous version is ready, and the host's `alloco` is back. Its copy is not needed again: a release before this one removes it as soon as it reads `rolled_back`.",
      asks: recorded,
    },
    Stuck: {
      data: {
        ...undone,
        needs: Schema.String,
        back: Schema.Literals(["RollingBack", "AwaitingPrevious"]),
      },
      about: "The rollback cannot go on by itself.",
      waits: "a person does what `needs` says, then runs `alloco update resume`",
    },
    Done: {
      data: copied,
      about: "The new version runs, and the copies from before the update are gone.",
      final: true,
    },
    RolledBack: {
      data: undone,
      about: "The previous version answered ready on the store from before the update.",
      final: true,
    },
  },
  signals: { Resume: { deadlineSeconds: Schema.Int.pipe(Schema.optionalKey) } },
  facts: {
    copied: (state) => "backup" in state && state.backup !== null,
    rollingBack: (state) => "failure" in state,
    /** The copies were put back. They are not put back again: the previous node writes since. */
    restored: (state) =>
      state._tag === "AwaitingPrevious" ||
      state._tag === "CheckingPrevious" ||
      state._tag === "Returned" ||
      state._tag === "RolledBack" ||
      (state._tag === "Stuck" && state.back === "AwaitingPrevious"),
    accepted: isAccepted,
  },
  on: {
    HandingOver: {
      Resume: { to: "HandingOver", data: anew.copying },
      Copied: {
        to: "Starting",
        data: (state, event) => ({ ...state, backup: event.backup, until: engine(state, event) }),
      },
      Refused: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          backup: null,
          failure: event.reason,
          until: copying(state, event),
        }),
      },
      Unknown: { stay: "The copies are made again. Nothing has started on them." },
      Deadline: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          backup: null,
          failure: `The store was not copied in ${asked(state.copySeconds, state, event)}.`,
          until: copying(state, event),
        }),
      },
    },
    Starting: {
      Resume: { to: "Starting", data: anew.engine },
      Started: {
        to: "Awaiting",
        data: (state, event) => ({ ...state, until: ready(state, event) }),
      },
      Refused: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: event.reason,
          until: copying(state, event),
        }),
      },
      Undecided: {
        to: "Paused",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: event.reason,
          back: "Starting" as const,
        }),
      },
      Unknown: {
        stay: "Starting again finds the container this update made. No answer does not say that it failed.",
      },
      Deadline: {
        to: "Paused",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The engine has not started the new version in ${asked(state.engineSeconds, state, event)}. Check the engine. ${again}`,
          back: "Starting" as const,
        }),
      },
    },
    Awaiting: {
      Resume: { to: "Awaiting", data: anew.ready },
      Ready: {
        to: "Settling",
        data: (state, event) => ({
          ...state,
          readyBy: state.until,
          until: settling(state, event, state.until),
        }),
      },
      NotReady: { stay: "It has until its deadline." },
      Gone: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: event.seen,
          until: copying(state, event),
        }),
      },
      Unknown: { stay: "One look without an answer says nothing about the new version." },
      // What the looks before found is not kept: the answer that says so may never have been
      // written, and an updater that starts again has seen none of them.
      Deadline: {
        to: "Judging",
        data: (state, event) => ({ ...state, until: engine(state, event) }),
      },
    },
    Judging: {
      Resume: { to: "Awaiting", data: anew.ready },
      Ready: {
        to: "Settling",
        data: (state, event) => ({
          ...state,
          readyBy: event.at,
          until: settling(state, event, event.at),
        }),
      },
      NotReady: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: event.seen,
          until: copying(state, event),
        }),
      },
      Gone: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: event.seen,
          until: copying(state, event),
        }),
      },
      Unknown: { stay: "One look without an answer says nothing about the new version." },
      Deadline: {
        to: "Paused",
        data: (state) => ({
          ...Struct.omit(state, ["until"]),
          needs: `No look at the new version got an answer after its ${state.deadlineSeconds}s. Check the engine. ${again}`,
          back: "Awaiting" as const,
        }),
      },
    },
    Settling: {
      Resume: { to: "Settling", data: anew.settling },
      Stayed: {
        to: "Accepted",
        data: (state) => Struct.omit(state, ["readyBy", "until"]),
      },
      NotReady: [
        {
          if: "its time to get ready is over",
          when: (state, event) => event.at >= state.readyBy,
          to: "RollingBack",
          data: (state, event) => ({
            ...Struct.omit(state, ["readyBy"]),
            failure: event.seen,
            until: copying(state, event),
          }),
        },
        { stay: "It has until its time to get ready is over. The watch starts again." },
      ],
      Gone: {
        to: "RollingBack",
        data: (state, event) => ({
          ...Struct.omit(state, ["readyBy"]),
          failure: event.seen,
          until: copying(state, event),
        }),
      },
      Undecided: {
        to: "Paused",
        data: (state, event) => ({
          ...Struct.omit(state, ["readyBy", "until"]),
          needs: event.reason,
          back: "Settling" as const,
        }),
      },
      Unknown: { stay: "The watch starts again. No answer does not say that it failed." },
      Deadline: {
        to: "Paused",
        data: (state) => ({
          ...Struct.omit(state, ["readyBy", "until"]),
          needs: `The new version said ready, and no watch of ${state.settleSeconds}s got to its end. Check the engine. ${again}`,
          back: "Settling" as const,
        }),
      },
    },
    Accepted: {
      Resume: { stay: "Nothing is left to wait for." },
      Recorded: { to: "Clearing", data: anew.engine },
      Unknown: { stay: "It is asked again." },
    },
    Clearing: {
      Resume: { to: "Clearing", data: anew.engine },
      Dropped: { to: "Done", data: (state) => Struct.omit(state, ["until"]) },
      Undecided: {
        to: "Paused",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: event.reason,
          back: "Clearing" as const,
        }),
      },
      Unknown: { stay: "The copies are removed again. There is no way back from here." },
      Deadline: {
        to: "Paused",
        data: (state) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The new version runs, but the node takes no changes until the copies from before the update are removed. ${UpdateRecord.DISK_ADVICE}`,
          back: "Clearing" as const,
        }),
      },
    },
    Paused: {
      Resume: [
        {
          if: "the new version is not started",
          when: (state) => state.back === "Starting",
          to: "Starting",
          data: (state, event) => anew.engine(Struct.omit(state, ["needs", "back"]), event),
        },
        {
          if: "the new version has not said ready",
          when: (state) => state.back === "Awaiting",
          to: "Awaiting",
          data: (state, event) => anew.ready(Struct.omit(state, ["needs", "back"]), event),
        },
        {
          if: "the new version has not stayed ready",
          when: (state) => state.back === "Settling",
          to: "Settling",
          data: (state, event) => anew.settling(Struct.omit(state, ["needs", "back"]), event),
        },
        {
          to: "Clearing",
          data: (state, event) => anew.engine(Struct.omit(state, ["needs", "back"]), event),
        },
      ],
    },
    RollingBack: {
      Resume: { to: "RollingBack", data: anew.copying },
      Restored: {
        to: "AwaitingPrevious",
        data: (state, event) => ({ ...state, until: engine(state, event) }),
      },
      Refused: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: event.reason,
          back: "RollingBack" as const,
        }),
      },
      Unknown: { stay: "The restore is done again from the copies, which it checks first." },
      Deadline: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The store was not restored in ${asked(state.copySeconds, state, event)}. Check the engine and the data disk. ${again}`,
          back: "RollingBack" as const,
        }),
      },
    },
    AwaitingPrevious: {
      Resume: { to: "AwaitingPrevious", data: anew.engine },
      Started: {
        to: "CheckingPrevious",
        data: (state, event) => ({ ...state, seen: NEVER, until: ready(state, event) }),
      },
      Refused: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: event.reason,
          back: "AwaitingPrevious" as const,
        }),
      },
      Unknown: { stay: "Starting again finds the container this update made." },
      Deadline: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The engine has not started the previous version in ${asked(state.engineSeconds, state, event)}. Check the engine. ${again}`,
          back: "AwaitingPrevious" as const,
        }),
      },
    },
    CheckingPrevious: {
      Resume: {
        to: "CheckingPrevious",
        data: (state, event) => ({ ...anew.ready(state, event), seen: NEVER }),
      },
      Ready: {
        to: "Returned",
        data: (state) => ({
          ...Struct.omit(state, ["seen", "until"]),
          backup: state.backup === null ? null : Struct.omit(state.backup, ["binary"]),
        }),
      },
      // Kept to tell the person what it says. Nothing is decided on it.
      NotReady: [
        {
          if: "it says something new",
          when: (state, event) => state.seen !== event.seen,
          to: "CheckingPrevious",
          data: (state, event) => ({ ...state, seen: event.seen }),
        },
        { stay: "It has until its deadline." },
      ],
      Gone: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["seen", "until"]),
          needs: event.seen,
          back: "AwaitingPrevious" as const,
        }),
      },
      Refused: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["seen", "until"]),
          needs: event.reason,
          back: "AwaitingPrevious" as const,
        }),
      },
      Unknown: { stay: "One look without an answer says nothing about the previous version." },
      Deadline: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["seen", "until"]),
          needs: `previous: The previous release is not ready: after ${asked(state.deadlineSeconds, state, event)}, ${state.seen}. Run \`alloco node logs ${state.from.name}\`, then \`alloco update resume\``,
          back: "AwaitingPrevious" as const,
        }),
      },
    },
    Returned: {
      Resume: { stay: "Nothing is left to wait for." },
      Recorded: { to: "RolledBack", data: (state) => state },
      Unknown: { stay: "It is asked again." },
    },
    Stuck: {
      Resume: [
        {
          if: "the store is not restored yet",
          when: (state) => state.back === "RollingBack",
          to: "RollingBack",
          data: (state, event) => anew.copying(Struct.omit(state, ["needs", "back"]), event),
        },
        {
          to: "AwaitingPrevious",
          data: (state, event) => anew.engine(Struct.omit(state, ["needs", "back"]), event),
        },
      ],
    },
    Done: { Resume: over },
    RolledBack: { Resume: over },
  },
});

/**
 * The stage that a release without the machine reads in `update.json`, and its boot guard acts
 * on. That release removes the copies when it reads an end, also one a power cut can take back, so
 * the state before each end is one that needs no copy again. Until the copy of the database is
 * gone, a node that reads `done` takes no changes.
 */
export const stageOf = (state: Machine.State<typeof Updater>): UpdateRecord.Stage => {
  switch (state._tag) {
    case "HandingOver":
    case "Starting":
    case "Awaiting":
    case "Judging":
    case "Settling":
    case "Accepted":
      return "running";
    case "Paused":
      return isAccepted(state) ? "done" : "running";
    case "Clearing":
    case "Done":
      return "done";
    case "RollingBack":
      return "rolling_back";
    case "AwaitingPrevious":
    case "CheckingPrevious":
    case "Returned":
      return "awaiting_previous";
    case "Stuck":
      return state.back === "RollingBack" ? "rolling_back" : "awaiting_previous";
    case "RolledBack":
      return "rolled_back";
  }
};

class UpdateRefused extends Schema.TaggedError<UpdateRefused>()("UpdateRefused", {
  updateId: Schema.String,
  version: Schema.String,
}) {
  override get message() {
    return `Update ${this.updateId} to ${this.version} has not ended. Finish it first: \`alloco update resume\`.`;
  }
}

/**
 * Starts `update`, as `Updater.run` decides it. An update that has not ended goes on when it puts
 * the same release on the node, whatever its ID, and is in the way of any other. One that ended
 * under the same ID is the answer, and one that ended under another ID is replaced.
 */
export const begin = Effect.fn("UpdaterMachine.begin")(function* <R>(
  driver: Driver.Driver<typeof Updater, R>,
  id: string,
  update: Machine.Initial<typeof Updater>,
) {
  const state = yield* driver.start(id, update, (ended) => ended.updateId !== update.updateId);
  const target = { ...update.to, restart: update.kind === "restart" };
  const same = settled(state)
    ? state.updateId === update.updateId
    : UpdateRecord.sameTarget(state, target);
  if (same) return state;
  return yield* UpdateRefused.make({ updateId: state.updateId, version: state.to.version });
});
