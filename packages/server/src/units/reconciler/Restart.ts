import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

export const POLICY = {
  crashWindowMs: 10 * 60_000,
  haltAfter: 3,
  backoffBaseMs: 1000,
  backoffMaxMs: 60_000,
  healthyRunMs: 10 * 60_000,
  retryBaseMs: 30_000,
  retryMaxMs: 30 * 60_000,
} as const;

const counts = {
  crashes: Schema.Array(Schema.Finite),
  streak: Schema.Int,
  retries: Schema.Int,
};
type Counts = Schema.Struct.Type<typeof counts>;
const clear = { crashes: [], streak: 0, retries: 0, due: null } as const;

type Crash = { readonly at: number; readonly lasted: number };
const counted = (state: Counts, event: Crash) => {
  const prior = event.lasted >= POLICY.healthyRunMs ? clear : state;
  const recent = prior.crashes.filter((at) => at > event.at - POLICY.crashWindowMs);
  return { crashes: [...recent, event.at], streak: prior.streak + 1, retries: state.retries };
};

const noDeadline = { stay: "no pending automatic restart" } as const;
const row = {
  Admit: { to: "open", data: () => clear },
  Crash: [
    {
      if: "too many crashes in the window",
      when: (state: Counts, event: Crash) =>
        counted(state, event).crashes.length >= POLICY.haltAfter,
      to: "halt",
      data: (state: Counts, event: Crash) => ({
        ...counted(state, event),
        due: null,
      }),
    },
    {
      to: "waiting",
      data: (state: Counts, event: Crash) => {
        const next = counted(state, event);
        const delay = Math.min(POLICY.backoffBaseMs * 2 ** (next.streak - 1), POLICY.backoffMaxMs);
        return { ...next, due: event.at + delay };
      },
    },
  ],
  FailedStart: {
    to: "waiting",
    data: ({ crashes, streak, retries }: Counts, { at }: { at: number }) => ({
      crashes,
      streak,
      retries: retries + 1,
      due: at + Math.min(POLICY.retryBaseMs * 2 ** retries, POLICY.retryMaxMs),
    }),
  },
  ClearDeadline: {
    to: "open",
    data: ({ crashes, streak, retries }: Counts) => ({ crashes, streak, retries, due: null }),
  },
  Ran: {
    to: "open",
    data: ({ crashes, streak }: Counts) => ({ crashes, streak, retries: 0, due: null }),
  },
  LostRun: {
    to: "open",
    data: ({ retries }: Counts) => ({ ...clear, retries }),
  },
} as const;

export const Restart = Machine.define({
  id: "Restart",
  initial: "open",
  states: {
    open: {
      data: { ...counts, due: Schema.Null },
      about: "No restart delay.",
      waits: "a run or start failure",
    },
    waiting: {
      data: { ...counts, due: Schema.Finite },
      about: "Delay automatic starts.",
      waits: "the deadline or a manual start",
    },
    halt: {
      data: { ...counts, due: Schema.Null },
      about: "Record the crash loop in SQLite.",
      waits: "the reconciler",
    },
  },
  signals: {
    Admit: {},
    Crash: { at: Schema.Int, lasted: Schema.Finite },
    FailedStart: { at: Schema.Int },
    ClearDeadline: {},
    Ran: {},
    LostRun: {},
  },
  on: {
    open: { ...row, ClearDeadline: noDeadline },
    waiting: row,
    halt: { ...row, ClearDeadline: noDeadline },
  },
});

export type RestartState = Machine.State<typeof Restart>;
export const fresh: RestartState = { _tag: "open", ...clear };
