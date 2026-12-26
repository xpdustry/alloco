/**
 * The update of the node container as a machine: what `Updater.ts` does by hand today. It ends on
 * a new version that stayed ready, or on the previous one with the store as it was.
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
  /** How long each stage may take before the update stops waiting for it. */
  deadlineSeconds: Schema.Int,
  /** How long the new version must stay ready, look after look. */
  settleSeconds: Schema.Int,
  startedAt: Schema.Int,
};
const copies = Schema.Struct({
  database: Schema.String,
  settings: Schema.String,
  binary: Schema.String.pipe(Schema.optionalKey),
});
const copied = { ...update, backup: copies };
const failed = { ...update, backup: Schema.NullOr(copies), failure: Schema.String };
const until = { until: Schema.Int };
const reason = { reason: Schema.String };
const seen = { seen: Schema.String };
const looking = {
  ...copied,
  ...until,
  /** Since when every look found it ready, and when the last look that answered was. */
  readySince: Schema.NullOr(Schema.Int),
  lastLook: Schema.Int,
  /** What the last look saw, when it found the new version not ready. */
  notReady: Schema.NullOr(Schema.String),
};

/** `Refused`: nothing was stopped, copied or changed. */
const handOver = Machine.question("handOver", { Copied: { backup: copies }, Refused: reason });
const startCandidate = Machine.question("startCandidate", { Started: {}, Refused: reason });
/** `Gone`: its container exited, restarted or is missing. `NotReady`: it runs and says so. */
const candidate = Machine.question("candidate", { Ready: {}, NotReady: seen, Gone: seen });
/** The new version restarts by itself from now on, and the previous binary is dropped. */
const keepCandidate = Machine.question("keepCandidate", { Kept: {} });
const dropCopies = Machine.question("dropCopies", { Dropped: {} });
/** Removes the new version first, then puts the copies back. */
const restoreStore = Machine.question("restoreStore", { Restored: {}, Refused: reason });
const startPrevious = Machine.question("startPrevious", { Started: {}, Refused: reason });
const previous = Machine.question("previous", { Ready: {}, NotReady: seen, Gone: seen });

const going = { stay: "The update is not waiting for anyone." } as const;
const over = { stay: "The update has ended." } as const;

/** Two looks further apart than this were not one after the other: something did not look. */
const LOOK_GAP = 30_000;

/** When a stage entered at `event.at` stops waiting. */
const within = (state: { readonly deadlineSeconds: number }, event: { readonly at: number }) =>
  event.at + state.deadlineSeconds * 1000;

type Looking = Schema.Struct.Type<typeof looking>;
const inARow = (state: Looking, event: { readonly at: number }) =>
  state.readySince !== null && event.at - state.lastLook <= LOOK_GAP;
const plain = (state: Looking) => Struct.omit(state, ["readySince", "lastLook", "notReady"]);

/**
 * Which node may open the store while the update is in `state`. After an update that ended, a
 * node of a later start or install may: `any`. After a rollback, any but the version that failed.
 */
export const mayBoot = (state: Machine.State<typeof Updater>) => {
  switch (state._tag) {
    case "HandingOver":
    case "Starting":
    case "Checking":
    case "Unsure":
    case "Accepted":
    case "Clearing":
      return "candidate";
    case "Done":
    case "Untouched":
      return "any";
    case "RollingBack":
      return "none";
    case "AwaitingPrevious":
    case "CheckingPrevious":
      return "previous";
    case "Stuck":
      return state.back === "RollingBack" ? "none" : "previous";
    case "RolledBack":
      return "any but the candidate";
  }
};

/** Whether nothing can change the store behind the node any more: only then it takes changes. */
export const settled = (state: Machine.State<typeof Updater>) =>
  state._tag === "Done" || state._tag === "RolledBack" || state._tag === "Untouched";

export const Updater = Machine.define({
  id: "Updater",
  initial: "HandingOver",
  states: {
    HandingOver: {
      data: { ...update, ...until },
      about: "The old node runs or is stopped. No other version has opened the store.",
      asks: handOver,
      until: "until",
    },
    Starting: {
      data: copied,
      about: "The copies of the store and the settings are durable. The old node is stopped.",
      asks: startCandidate,
    },
    Checking: {
      data: looking,
      about: "The new version was started and may have changed the store.",
      asks: candidate,
      until: "until",
    },
    Unsure: {
      data: copied,
      about: "The time to get ready is over, and no look has found the new version not ready.",
      asks: candidate,
    },
    Accepted: {
      data: copied,
      about: "The new version stayed ready. Nothing rolls the store back any more.",
      asks: keepCandidate,
    },
    Clearing: {
      data: copied,
      about: "The new version restarts by itself. It takes no changes while the copies exist.",
      asks: dropCopies,
    },
    RollingBack: {
      data: { ...failed, ...until },
      about: "No node may open the store. The new version may have changed it.",
      asks: restoreStore,
      until: "until",
    },
    AwaitingPrevious: {
      data: { ...failed, ...until },
      about: "The store is the copy from before the update. Only the previous version may open it.",
      asks: startPrevious,
      until: "until",
    },
    CheckingPrevious: {
      data: { ...failed, ...until },
      about: "The previous version was started on the store from before the update.",
      asks: previous,
      until: "until",
    },
    Stuck: {
      data: {
        ...failed,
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
      data: failed,
      about: "The previous version answered ready on the store from before the update.",
      final: true,
    },
    Untouched: {
      data: { ...update, ...reason },
      about: "The update was refused before it stopped, copied or changed anything.",
      final: true,
    },
  },
  signals: { Resume: {} },
  facts: {
    copied: (state) => "backup" in state && state.backup !== null,
    rollingBack: (state) => "failure" in state,
    accepted: (state) =>
      state._tag === "Accepted" || state._tag === "Clearing" || state._tag === "Done",
  },
  on: {
    HandingOver: {
      Resume: going,
      Copied: { to: "Starting", data: (state, event) => ({ ...state, backup: event.backup }) },
      Refused: { to: "Untouched", data: (state, event) => ({ ...state, reason: event.reason }) },
      Unknown: { stay: "The copies are made again. Nothing has started on them." },
      Deadline: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          backup: null,
          failure: `The store was not copied within ${state.deadlineSeconds}s.`,
          until: within(state, event),
        }),
      },
    },
    Starting: {
      Resume: going,
      Started: {
        to: "Checking",
        data: (state, event) => ({
          ...state,
          readySince: null,
          lastLook: event.at,
          notReady: null,
          until: within(state, event),
        }),
      },
      Refused: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: event.reason,
          until: within(state, event),
        }),
      },
      Unknown: {
        stay: "Starting again finds the container this update made. No answer does not say that it failed.",
      },
    },
    Checking: {
      Resume: going,
      Ready: [
        {
          if: "ready for the whole settle period",
          when: (state, event) =>
            inARow(state, event) &&
            event.at - (state.readySince ?? event.at) >= state.settleSeconds * 1000,
          to: "Accepted",
          data: (state) => Struct.omit(plain(state), ["until"]),
        },
        {
          if: "ready at the look before",
          when: inARow,
          to: "Checking",
          data: (state, event) => ({ ...state, lastLook: event.at }),
        },
        {
          to: "Checking",
          data: (state, event) => ({
            ...state,
            readySince: event.at,
            lastLook: event.at,
            notReady: null,
          }),
        },
      ],
      NotReady: {
        to: "Checking",
        data: (state, event) => ({
          ...state,
          readySince: null,
          lastLook: event.at,
          notReady: event.seen,
        }),
      },
      Gone: {
        to: "RollingBack",
        data: (state, event) => ({
          ...plain(state),
          failure: event.seen,
          until: within(state, event),
        }),
      },
      Unknown: [
        {
          if: "the look before said something",
          when: (state) => state.readySince !== null || state.notReady !== null,
          to: "Checking",
          data: (state) => ({ ...state, readySince: null, notReady: null }),
        },
        { stay: "One look without an answer says nothing about the new version." },
      ],
      Deadline: [
        {
          if: "the last look found it not ready",
          when: (state) => state.notReady !== null,
          to: "RollingBack",
          data: (state, event) => ({
            ...plain(state),
            failure: `The new version was not ready within ${state.deadlineSeconds}s: ${state.notReady}`,
            until: within(state, event),
          }),
        },
        { to: "Unsure", data: (state) => Struct.omit(plain(state), ["until"]) },
      ],
    },
    Unsure: {
      Resume: going,
      Ready: {
        to: "Checking",
        data: (state, event) => ({
          ...state,
          readySince: event.at,
          lastLook: event.at,
          notReady: null,
          until: within(state, event),
        }),
      },
      NotReady: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: `The new version was not ready within ${state.deadlineSeconds}s: ${event.seen}`,
          until: within(state, event),
        }),
      },
      Gone: {
        to: "RollingBack",
        data: (state, event) => ({ ...state, failure: event.seen, until: within(state, event) }),
      },
      Unknown: {
        stay: "No answer does not say that it failed. The update goes on when the engine answers.",
      },
    },
    Accepted: {
      Resume: going,
      Kept: { to: "Clearing", data: (state) => state },
      Unknown: { stay: "It is done again. There is no way back from here." },
    },
    Clearing: {
      Resume: going,
      Dropped: { to: "Done", data: (state) => state },
      Unknown: { stay: "The copies are removed again. There is no way back from here." },
    },
    RollingBack: {
      Resume: going,
      Restored: {
        to: "AwaitingPrevious",
        data: (state, event) => ({ ...state, until: within(state, event) }),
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
        data: (state) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The store was not restored within ${state.deadlineSeconds}s. Check the engine and the disk.`,
          back: "RollingBack" as const,
        }),
      },
    },
    AwaitingPrevious: {
      Resume: going,
      Started: {
        to: "CheckingPrevious",
        data: (state, event) => ({ ...state, until: within(state, event) }),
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
        data: (state) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The previous version could not be started within ${state.deadlineSeconds}s. Read its log.`,
          back: "AwaitingPrevious" as const,
        }),
      },
    },
    CheckingPrevious: {
      Resume: going,
      Ready: { to: "RolledBack", data: (state) => Struct.omit(state, ["until"]) },
      NotReady: { stay: "It has until its deadline." },
      Gone: {
        to: "Stuck",
        data: (state, event) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The previous version does not stay up (${event.seen}). Read its log.`,
          back: "AwaitingPrevious" as const,
        }),
      },
      Unknown: { stay: "One look without an answer says nothing about the previous version." },
      Deadline: {
        to: "Stuck",
        data: (state) => ({
          ...Struct.omit(state, ["until"]),
          needs: `The previous version was not ready within ${state.deadlineSeconds}s. Read its log.`,
          back: "AwaitingPrevious" as const,
        }),
      },
    },
    Stuck: {
      Resume: [
        {
          if: "the store is not restored yet",
          when: (state) => state.back === "RollingBack",
          to: "RollingBack",
          data: (state, event) => ({
            ...Struct.omit(state, ["needs", "back"]),
            until: within(state, event),
          }),
        },
        {
          to: "AwaitingPrevious",
          data: (state, event) => ({
            ...Struct.omit(state, ["needs", "back"]),
            until: within(state, event),
          }),
        },
      ],
    },
    Done: { Resume: over },
    RolledBack: { Resume: over },
    Untouched: { Resume: over },
  },
});

/** The stage that a release without the machine reads in `update.json`, and its boot guard acts on. */
export const stageOf = (state: Machine.State<typeof Updater>): UpdateRecord.Stage => {
  switch (state._tag) {
    case "HandingOver":
    case "Starting":
    case "Checking":
    case "Unsure":
    case "Accepted":
    case "Clearing":
      return "running";
    case "RollingBack":
      return "rolling_back";
    case "AwaitingPrevious":
    case "CheckingPrevious":
      return "awaiting_previous";
    case "Stuck":
      return state.back === "RollingBack" ? "rolling_back" : "awaiting_previous";
    case "Done":
      return "done";
    case "RolledBack":
    case "Untouched":
      return "rolled_back";
  }
};

class UpdateRefused extends Schema.TaggedError<UpdateRefused>()("UpdateRefused", {
  updateId: Schema.String,
  version: Schema.String,
  /** `unfinished`: another update has not ended. `target`: the same ID names another release. */
  why: Schema.Literals(["unfinished", "target"]),
}) {
  override get message() {
    return this.why === "unfinished"
      ? `Update ${this.updateId} to ${this.version} has not ended. Finish it first: \`alloco update resume\`.`
      : `Update ${this.updateId} is already the update to ${this.version}. Start this one under another ID.`;
  }
}

/**
 * Starts `update` in place of one that has ended. The same update started again is the one that
 * is there, wherever it has got to.
 */
export const begin = Effect.fn("UpdaterMachine.begin")(function* <R>(
  driver: Driver.Driver<typeof Updater, R>,
  id: string,
  update: Machine.Initial<typeof Updater>,
) {
  const state = yield* driver.start(id, update, (ended) => ended.updateId !== update.updateId);
  const refused = (why: UpdateRefused["why"]) =>
    UpdateRefused.make({ updateId: state.updateId, version: state.to.version, why });
  if (state.updateId !== update.updateId) return yield* refused("unfinished");
  if (state.to.digest !== update.to.digest) return yield* refused("target");
  return state;
});
