import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

/**
 * `ready` only once a full pass since the engine came back has recorded its volumes again. Until
 * then a volume the engine does not have may still be recorded from its directory, not lost.
 */
export type Phase = "offline" | "recovering" | "ready";

/** `answered`: a full pass reached the engine. `recovered`: that pass finished with the volumes. */
export type Event = "lost" | "answered" | "recovered";

export const next = (phase: Phase, event: Event): Phase => {
  if (event === "lost") return "offline";
  if (event === "answered") return "recovering";
  return phase === "recovering" ? "ready" : phase;
};

interface Shape {
  readonly current: Effect.Effect<Phase>;
  readonly tell: (event: Event) => Effect.Effect<Phase>;
}

export class EnginePhase extends Context.Service<EnginePhase, Shape>()(
  "alloco/units/EnginePhase",
) {}

const make = Effect.map(Ref.make<Phase>("offline"), (phase) =>
  EnginePhase.of({
    current: Ref.get(phase),
    tell: (event) => Ref.updateAndGet(phase, (now) => next(now, event)),
  }),
);

export const layer = Layer.effect(EnginePhase, make);
