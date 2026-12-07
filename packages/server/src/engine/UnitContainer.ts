/**
 * Identifies a unit's server container by its unique Docker name rather than its cached ID.
 * Containers carrying a unit's labels under another name are treated as strays (reported, never
 * adopted).
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { Label, objectName } from "./Labels.ts";
import type { ContainerSummary, EngineShape } from "./Objects.ts";

export const nameHolder = (
  installation: string,
  unitId: string,
  found: ReadonlyArray<ContainerSummary>,
): Option.Option<ContainerSummary> => {
  const name = objectName(installation, unitId);
  return Arr.findFirst(
    found,
    (container) =>
      container.labels[Label.unit] === unitId &&
      container.labels[Label.kind] === "server" &&
      container.name === name,
  );
};

export const straysOf = (
  installation: string,
  found: ReadonlyArray<ContainerSummary>,
): ReadonlyArray<ContainerSummary> =>
  Arr.filter(found, (container) => {
    const unitId = container.labels[Label.unit];
    return (
      container.labels[Label.kind] === "server" &&
      unitId !== undefined &&
      container.name !== objectName(installation, unitId)
    );
  });

export const findStrays = (engine: EngineShape) =>
  Effect.map(engine.listContainers({ [Label.kind]: "server" }), (found) =>
    straysOf(engine.installation, found),
  );

const findUnitContainer = (engine: EngineShape, unitId: string) =>
  Effect.map(engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" }), (found) =>
    nameHolder(engine.installation, unitId, found),
  );

export const inspectUnitContainer = (engine: EngineShape, unitId: string) =>
  Effect.flatMap(findUnitContainer(engine, unitId), (found) =>
    Option.match(found, {
      onNone: () => Effect.succeedNone,
      onSome: (holder) =>
        engine
          .inspectContainer(holder.id)
          .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone })),
    }),
  );
