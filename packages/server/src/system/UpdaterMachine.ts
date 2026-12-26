/**
 * The update of the node container as a machine: what `Updater.ts` does by hand today. It ends on
 * a new version that stayed ready, or on the previous one with the store as it was.
 */
import * as Machine from "@alloco/core/machines/Machine.ts";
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
  /** How many looks in a row must find the new version ready. */
  looks: Schema.Int,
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

const handOver = Machine.question("handOver", { Copied: { backup: copies }, Refused: reason });
const startCandidate = Machine.question("startCandidate", { Started: {}, Refused: reason });
/** `Gone`: its container exited, restarted or is missing. `NotReady`: it runs and says so. */
const candidate = Machine.question("candidate", { Ready: {}, NotReady: seen, Gone: seen });
const restoreStore = Machine.question("restoreStore", { Restored: {}, Refused: reason });
const startPrevious = Machine.question("startPrevious", { Started: {}, Refused: reason });
const previous = Machine.question("previous", { Ready: {}, NotReady: seen, Gone: seen });

const going = { stay: "The update is not waiting for anyone." } as const;

/** When a stage entered at `event.at` stops waiting. */
const within = (state: { readonly deadlineSeconds: number }, event: { readonly at: number }) =>
  event.at + state.deadlineSeconds * 1000;

/** Which node may open the store while the update is in `state`. */
export const mayBoot = (state: Machine.State<typeof Updater>) => {
  switch (state._tag) {
    case "HandingOver":
    case "Starting":
    case "Checking":
    case "Done":
      return "candidate";
    case "RollingBack":
      return "none";
    case "AwaitingPrevious":
    case "CheckingPrevious":
    case "RolledBack":
      return "previous";
    case "Stuck":
      return state.back === "RollingBack" ? "none" : "previous";
  }
};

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
      data: { ...copied, ...until },
      about: "The copies of the store and the settings are durable. The old node is stopped.",
      asks: startCandidate,
      until: "until",
    },
    Checking: {
      data: { ...copied, ...until, ready: Schema.Int },
      about: "The new version was started and may have changed the store.",
      asks: candidate,
      until: "until",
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
      about: "The new version was ready for every look of the settle period.",
      final: true,
    },
    RolledBack: {
      data: failed,
      about: "The previous version answered ready on the store from before the update.",
      final: true,
    },
  },
  signals: { Resume: {} },
  facts: {
    copied: (state) => "backup" in state && state.backup !== null,
    rollingBack: (state) => "failure" in state,
  },
  on: {
    HandingOver: {
      Resume: going,
      Copied: {
        to: "Starting",
        data: (state, event) => ({
          ...state,
          backup: event.backup,
          until: within(state, event),
        }),
      },
      Refused: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          backup: null,
          failure: event.reason,
          until: within(state, event),
        }),
      },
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
          ready: 0,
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
      Unknown: { stay: "Starting again finds the container this update made." },
      Deadline: {
        to: "RollingBack",
        data: (state, event) => ({
          ...state,
          failure: `The new version could not be started within ${state.deadlineSeconds}s.`,
          until: within(state, event),
        }),
      },
    },
    Checking: {
      Resume: going,
      Ready: [
        {
          if: "ready for the whole settle period",
          when: (state) => state.ready + 1 >= state.looks,
          to: "Done",
          data: (state) => Struct.omit(state, ["until", "ready"]),
        },
        { to: "Checking", data: (state) => ({ ...state, ready: state.ready + 1 }) },
      ],
      NotReady: [
        {
          if: "it was ready before",
          when: (state) => state.ready > 0,
          to: "Checking",
          data: (state) => ({ ...state, ready: 0 }),
        },
        { stay: "It has until its deadline." },
      ],
      Gone: {
        to: "RollingBack",
        data: (state, event) => ({
          ...Struct.omit(state, ["ready"]),
          failure: event.seen,
          until: within(state, event),
        }),
      },
      Unknown: [
        {
          if: "it was ready before",
          when: (state) => state.ready > 0,
          to: "Checking",
          data: (state) => ({ ...state, ready: 0 }),
        },
        { stay: "One look without an answer says nothing about the new version." },
      ],
      Deadline: {
        to: "RollingBack",
        data: (state, event) => ({
          ...Struct.omit(state, ["ready"]),
          failure: `The new version was not ready within ${state.deadlineSeconds}s.`,
          until: within(state, event),
        }),
      },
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
      Started: { to: "CheckingPrevious", data: (state) => state },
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
      Gone: { to: "AwaitingPrevious", data: (state) => state },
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
    Done: { Resume: { stay: "The update is finished." } },
    RolledBack: { Resume: { stay: "The update was rolled back." } },
  },
});
