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
const recover = {
  to: "none",
  data: (_: unknown, event: { recoveredBy: number }) => ({ readyBy: event.recoveredBy }),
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
    Grant: { at: Schema.Int },
    Start: { at: Schema.Int, withinMs: Schema.Finite },
    Release: {},
    Waiting: { at: Schema.Int, recoveredBy: Schema.Finite },
    Resumed: { pausedMs: Schema.Finite },
  },
  on: {
    none: {
      Queue: queue,
      Grant: stale,
      Start: start,
      Release: { stay: "already free" },
      Waiting: [
        { if: "deadline known", when: (slot) => slot.readyBy !== null, stay: "keep the deadline" },
        recover,
      ],
      Resumed: {
        to: "none",
        data: (slot, event) => ({
          readyBy: slot.readyBy === null ? null : slot.readyBy + event.pausedMs,
        }),
      },
    },
    queued: {
      Queue: queue,
      Grant: { to: "held", data: (slot, event) => ({ readyBy: event.at + slot.withinMs }) },
      Start: start,
      Release: release,
      Waiting: recover,
      Resumed: { stay: "the readiness clock has not started" },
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
      Waiting: [
        { if: "deadline reached", when: (slot, event) => event.at >= slot.readyBy, ...release },
        { stay: "still waiting for readiness" },
      ],
      Resumed: {
        to: "held",
        data: (slot, event) => ({ readyBy: slot.readyBy + event.pausedMs }),
      },
    },
  },
});

export type Slot = Machine.State<typeof StartSlot>;
export const free = (readyBy: number | null = null): Slot => ({ _tag: "none", readyBy });
export const released = (slot: Slot) =>
  slot._tag === "none" ? slot : StartSlot.transition(slot, { _tag: "Release" });

export const expire = (slot: Slot, at: number) =>
  slot._tag === "held"
    ? StartSlot.transition(slot, { _tag: "Waiting", at, recoveredBy: slot.readyBy })
    : slot;

export const ready = (slot: Slot) => ({
  slot: released(slot),
  probedAt: null,
  probeSeq: null,
});

const LATE_PROBE_MS = 30_000;

export const waiting = (
  memory: { readonly slot: Slot; readonly readyLate: boolean; readonly probedAt: number | null },
  at: number,
  recoveredBy: number,
  intervalMs: number,
) => {
  const slot = StartSlot.transition(memory.slot, { _tag: "Waiting", at, recoveredBy });
  const readyBy = slot.readyBy ?? recoveredBy;
  const late = at >= readyBy;
  const every = late ? Math.max(intervalMs, LATE_PROBE_MS) : intervalMs;
  const due = memory.probedAt === null || at - memory.probedAt >= every;
  const probedAt = due ? at : (memory.probedAt ?? at);
  return {
    due,
    justLate: late && !memory.readyLate,
    wakeAt: late ? probedAt + every : Math.min(probedAt + every, readyBy),
    progress: { slot, readyLate: late, probedAt },
  };
};

/** A grant or expiry can race the SQLite commit of a pass. Neither may be undone by that pass. */
export const afterPass = (seen: Slot, planned: Slot, current: Slot): Slot => {
  if (seen._tag === "queued" && planned._tag === "queued" && current._tag === "held")
    return current;
  if (seen._tag === "held" && current._tag === "none" && planned._tag === "held")
    return free(planned.readyBy);
  return planned;
};
