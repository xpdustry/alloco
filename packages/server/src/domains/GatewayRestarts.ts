import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

export const MAX_ADMIN_RESTARTS = 3;
const MINUTE = 60_000;
const arm = { to: "armed", data: () => ({ inRow: 0 }) } as const;
const answered = [
  {
    if: "the socket answered continuously for fifteen minutes",
    when: (_: unknown, event: { readonly at: number; readonly since: number }) =>
      event.at - event.since >= 15 * MINUTE,
    ...arm,
  },
  { stay: "brief answers after each restart could cause an endless restart loop" },
] as const;

const Restarts = Machine.define({
  id: "GatewayRestarts",
  initial: "armed",
  states: {
    armed: {
      data: { inRow: Schema.Int },
      about: "automatic restarts enabled",
      waits: "socket check",
    },
    held: {
      data: { since: Schema.Int },
      about: "leave the gateway serving",
      waits: "recovery or manual sync",
    },
  },
  signals: {
    Silent: { at: Schema.Int, since: Schema.Int, previous: Schema.NullOr(Schema.Int) },
    Answered: { at: Schema.Int, since: Schema.Int },
    Sync: {},
  },
  on: {
    armed: {
      Silent: [
        {
          if: "still in the grace period or backing off",
          when: ({ inRow }, { at, since, previous }) =>
            at - since < 2 * MINUTE ||
            (inRow > 0 && previous !== null && at - previous < MINUTE * 2 ** inRow),
          stay: "wait for the socket",
        },
        {
          if: "restart budget exhausted",
          when: ({ inRow }) => inRow >= MAX_ADMIN_RESTARTS,
          to: "held",
          data: (_, { at }) => ({ since: at }),
        },
        { to: "armed", data: ({ inRow }) => ({ inRow: inRow + 1 }) },
      ],
      Answered: [
        { if: "no restarts to clear", when: ({ inRow }) => inRow === 0, stay: "already armed" },
        ...answered,
      ],
      Sync: arm,
    },
    held: {
      Silent: { stay: "automatic restarts suspended" },
      Answered: answered,
      Sync: { to: "armed", data: () => ({ inRow: 1 }) },
    },
  },
});

export type Budget = Machine.State<typeof Restarts>;
export const armed: Budget = { _tag: "armed", inRow: 0 };
export const next = Restarts.transition;
