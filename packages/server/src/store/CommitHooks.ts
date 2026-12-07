import type { Events } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Extension point wired by `app/` to deliver committed events without introducing a `store/` -> `events/` dependency. */
interface Shape {
  /** Receives each commit's sequenced events in commit order inside the uninterruptible commit lock; must not block. */
  readonly onEvents: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>;
}

export class CommitHooks extends Context.Service<CommitHooks, Shape>()(
  "alloco/store/CommitHooks",
) {}

const make = Effect.succeed(CommitHooks.of({ onEvents: () => Effect.void }));

export const layer = Layer.effect(CommitHooks, make);
