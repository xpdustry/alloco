import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

const lost = { to: "offline" } as const;
const adopt = { to: "recovering" } as const;
const stale = { stay: "no recovery in progress" } as const;

/** Only a completed volume adoption since the last disconnect permits a light sweep. */
const Availability = Machine.define({
  id: "EngineAvailability",
  initial: "offline",
  states: {
    offline: { data: {}, about: "engine unavailable", waits: "successful probe" },
    recovering: { data: {}, about: "volume records may be missing", waits: "volume adoption" },
    ready: { data: {}, about: "volume adoption completed", waits: "next probe" },
  },
  signals: { lost: {}, full: {}, light: {}, recovered: {} },
  on: {
    offline: { lost, full: adopt, light: adopt, recovered: stale },
    recovering: { lost, full: adopt, light: adopt, recovered: { to: "ready" } },
    ready: { lost, full: adopt, light: { stay: "already recovered" }, recovered: stale },
  },
});

export type Phase = Machine.State<typeof Availability>["_tag"];
export type Event = Machine.Signal<typeof Availability>["_tag"];

export const next = (phase: Phase, event: Event): Phase =>
  Availability.transition({ _tag: phase }, { _tag: event })._tag;

const make = Effect.map(Ref.make<Phase>("offline"), (phase) => ({
  current: Ref.get(phase),
  tell: (event: Event) => Ref.updateAndGet(phase, (now) => next(now, event)),
}));

export class EngineAvailability extends Context.Service<
  EngineAvailability,
  Effect.Success<typeof make>
>()("alloco/units/EngineAvailability") {}

export const layer = Layer.effect(EngineAvailability, make);
