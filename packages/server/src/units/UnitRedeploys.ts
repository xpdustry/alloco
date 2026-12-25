import { Ids, type Runtime, Access } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import * as Locks from "#ops/Locks.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { appendHistory } from "./reconciler/ReconcileRows.ts";
import type { UnitChangeCommits } from "./UnitChangeCommits.ts";
import { UnitContainers } from "./UnitContainers.ts";
import { recordedProcess, invalid, heldDigest } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";

/** A redeploy whose digest another one saved first: it rolls its operation back. */
class RedeployUnchanged extends Schema.TaggedError<RedeployUnchanged>()("RedeployUnchanged", {}) {}

interface UnitRedeploysDependencies {
  readonly commitOperation: UnitChangeCommits["commitOperation"];
}

export const makeUnitRedeploys = Effect.fnUntraced(function* ({
  commitOperation,
}: UnitRedeploysDependencies) {
  const readDb = yield* ReadDb;
  const containers = yield* UnitContainers;

  /**
   * Asks the registry for the server's image again with its organisation's credentials. When the
   * digest moved (or with `force`), an operation saves it and restarts a running server on it; a
   * stopped server keeps its state and runs the new digest at its next start.
   */
  const redeploy = Effect.fn("UnitChanges.redeploy")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Runtime.RedeployRequest,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    const { before } = yield* readDb.read(recordedProcess(unitId));
    if (before === null) return yield* invalid(`${unitId} runs no image yet.`);
    if (Option.isSome(BuildRows.builtFrom(before.image))) {
      return yield* invalid(`${unitId} runs a build's image: deploy a new build instead.`);
    }
    const held = yield* readDb.read(heldDigest(unitId, before.image));
    const imageDigest = yield* containers.pin(located.unit.projectId, before.image).pipe(
      Effect.catchTags({
        ImageUnresolved: (unresolved) =>
          Conflict.make({ code: "image_unresolved", detail: unresolved.message }),
      }),
    );
    const result = (
      from: string | null,
      operationId: Ids.OperationId | null,
    ): Runtime.RedeployResult => ({
      unitId,
      image: before.image,
      imageDigest,
      changed: from !== imageDigest,
      operationId,
    });
    // The digest answers the image read above; an edit since then asked about another.
    const refuseIfImageMoved = Effect.fn("UnitChanges.refuseIfImageMoved")(function* () {
      yield* fetchUnit(unitId);
      const { before: now } = yield* recordedProcess(unitId);
      if (now?.image !== before.image) {
        return yield* Conflict.make({
          code: "stale_revision",
          detail: `${unitId}'s image changed while its redeploy was asked. Retry it.`,
        });
      }
    });
    const unforced = input.force !== true;
    if (Option.getOrNull(held) === imageDigest && unforced) {
      yield* readDb.read(refuseIfImageMoved());
      return result(imageDigest, null);
    }
    // Another redeploy may have saved a digest while the registry was asked: the transition this
    // one files starts from the digest held at commit.
    const heldAtCommit = yield* Ref.make(Option.getOrNull(held));
    const committed = yield* Effect.suspend(() =>
      commitOperation(
        principal,
        {
          action: "power.redeploy",
          targets: { unit: unitId },
          request: { force: !unforced, imageDigest },
          kind: "unit.redeploy",
          unitId,
          scope: Access.unitScope(unitId),
          checks: [],
          locks: [Locks.unitLock(unitId)],
          steps: [
            {
              tag: UNIT_STEPS.repin,
              input: { unitId, resolved: { image: before.image, imageDigest } },
            },
            { tag: UNIT_STEPS.repinned, input: { unitId } },
            { tag: UNIT_STEPS.restart, input: { unitId, mode: "restart" } },
          ],
          write: Effect.fn("UnitChanges.redeployWrite")(function* (operation) {
            yield* refuseIfImageMoved();
            const from = yield* Effect.map(heldDigest(unitId, before.image), Option.getOrNull);
            if (from === imageDigest && unforced) return yield* RedeployUnchanged.make({});
            yield* Ref.set(heldAtCommit, from);
            const now = yield* Clock.currentTimeMillis;
            const { actor } = yield* PrincipalLoader.loadSubject(principal, now);
            const filed = yield* appendHistory({
              unitId,
              actor: PrincipalLoader.actorKey(actor),
              verb: "unit.redeploy",
              detail: { image: before.image, from, to: imageDigest, changed: from !== imageDigest },
              at: now,
              operationId: operation,
            });
            return [filed];
          }),
        },
        // The API already refuses this while the engine is down.
        () => Effect.void,
      ),
    ).pipe(Effect.asSome, Effect.catchTags({ RedeployUnchanged: () => Effect.succeedNone }));
    if (Option.isNone(committed)) return result(imageDigest, null);
    const from = yield* Ref.get(heldAtCommit);
    return result(from, committed.value);
  });

  return { redeploy };
});
