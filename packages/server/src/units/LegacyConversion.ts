import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { inspectUnitContainer } from "@alloco/runtime/engine/UnitContainer.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";

// The engine answers within moments or is away; booting should not wait on a black-holed socket.
const ASK_ENGINE_FOR = Duration.seconds(20);

/**
 * Converts the fingerprints an earlier alloco stored, at boot. The old hash covered the tmpfs size
 * its container was created with, which a live resize never changed but the record forgot, so the
 * size is read from the container itself. With the engine away, units are matched against likely
 * sizes instead, and what that cannot reproduce stays as it was.
 */
export const convertLegacyFingerprints = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const legacy = yield* readDb.read(UnitConfig.legacyUnits);
  if (legacy.length === 0) return;
  const created = yield* Effect.forEach(
    legacy,
    (unitId) =>
      readDb.read(AppliedContainers.of(unitId)).pipe(
        Effect.flatMap((recorded) => inspectUnitContainer(engine, unitId, recorded)),
        Effect.map((found) =>
          Option.map(
            found,
            (container) => [unitId, UnitConfig.createdTmpBytes(container.hostConfig)] as const,
          ),
        ),
      ),
    { concurrency: 4 },
  ).pipe(
    Effect.map(
      (found): ReadonlyMap<Ids.UnitId, ReadonlyArray<number>> => new Map(Arr.getSomes(found)),
    ),
    Effect.timeoutOrElse({ duration: ASK_ENGINE_FOR, orElse: () => Effect.succeed(new Map()) }),
    // Whatever the engine says, the node boots: the likely sizes are the fallback.
    Effect.orElseSucceed(() => new Map()),
  );
  yield* (yield* CommitCoordinator).commit(
    Effect.as(UnitConfig.convertLegacy(created), { result: undefined }),
  );
});
