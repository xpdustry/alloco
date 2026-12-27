import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Schema from "effect/Schema";

const queue = {
  to: "queued",
  data: (_: unknown, event: { withinMs: number }) => ({ withinMs: event.withinMs, readyBy: null }),
} as const;
const start = {
  to: "none",
  data: (_: unknown, event: { at: number; withinMs: number }) => ({
    readyBy: event.at + event.withinMs,
  }),
} as const;
const release = {
  to: "none",
  data: (slot: { readyBy: number | null }) => ({ readyBy: slot.readyBy }),
} as const;
const stale = { stay: "only a queued server can take a slot" } as const;

export const StartSlot = Machine.define({
  id: "StartSlot",
  initial: "none",
  states: {
    none: {
      data: { readyBy: Schema.NullOr(Schema.Finite) },
      about: "No slot. A run can still have a readiness deadline.",
      waits: "the reconciler",
    },
    queued: {
      data: { withinMs: Schema.Finite, readyBy: Schema.Null },
      about: "Waiting for a slot. The readiness clock has not started.",
      waits: "the start queue",
    },
    held: {
      data: { readyBy: Schema.Finite },
      about: "One automatic start counts against the node limit.",
      waits: "readiness or expiry",
    },
  },
  signals: {
    Queue: { withinMs: Schema.Finite },
    Grant: {},
    Start: { withinMs: Schema.Finite },
    Release: {},
  },
  on: {
    none: { Queue: queue, Grant: stale, Start: start, Release: { stay: "already free" } },
    queued: {
      Queue: queue,
      Grant: { to: "held", data: (slot, event) => ({ readyBy: event.at + slot.withinMs }) },
      Start: start,
      Release: release,
    },
    held: {
      Queue: queue,
      Grant: stale,
      Start: [
        {
          if: "grant still valid",
          when: (slot, event) => slot.readyBy > event.at,
          stay: "keep the original deadline",
        },
        start,
      ],
      Release: release,
    },
  },
});

export type Slot = Machine.State<typeof StartSlot>;
export const free = (readyBy: number | null = null): Slot => ({ _tag: "none", readyBy });
export const released = (slot: Slot, at: number) =>
  slot._tag === "none" ? slot : StartSlot.transition(slot, { _tag: "Release", at });

/** A grant or expiry can race the SQLite commit of a pass. Neither may be undone by that pass. */
export const afterPass = (seen: Slot, planned: Slot, current: Slot): Slot => {
  if (seen._tag === "queued" && planned._tag === "queued" && current._tag === "held")
    return current;
  if (seen._tag === "held" && current._tag === "none" && planned._tag === "held")
    return free(planned.readyBy);
  return planned;
};
