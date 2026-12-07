/**
 * Verifies a named Docker volume exists and belongs to this installation before mounting.
 * Docker silently auto-creates missing named volumes empty and unlabelled on container create,
 * so callers must run this check first to surface lost volumes instead.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { EngineFailure } from "./Errors.ts";
import { Label } from "./Labels.ts";
import type { EngineShape } from "./Objects.ts";

export class VolumeLost extends Schema.TaggedError<VolumeLost>()("VolumeLost", {
  engineVolume: Schema.String,
  volumeId: Schema.NullOr(Schema.String),
}) {
  override get message() {
    const which = this.volumeId === null ? "" : `volume ${this.volumeId}'s `;
    return `${which}engine volume ${this.engineVolume} is lost; it is never recreated empty`;
  }
}

export const isPresent = (
  engine: EngineShape,
  engineVolume: string,
  volumeId?: string,
): Effect.Effect<boolean, EngineFailure> =>
  engine.inspectVolume(engineVolume).pipe(
    Effect.map((found) => volumeId === undefined || found.labels[Label.volume] === volumeId),
    Effect.catchTags({ EngineNotFound: () => Effect.succeed(false) }),
  );

export const requirePresent = (
  engine: EngineShape,
  engineVolume: string,
  volumeId?: string,
): Effect.Effect<void, VolumeLost | EngineFailure> =>
  Effect.flatMap(isPresent(engine, engineVolume, volumeId), (present) =>
    present
      ? Effect.void
      : Effect.fail(VolumeLost.make({ engineVolume, volumeId: volumeId ?? null })),
  );
