/** Records console line sequence bounds on unit run rows as attaches open and drain. */
import { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { ConsoleBroker, type RunLines } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CommitCoordinator } from "#store/Commit.ts";

import * as ReconcileRows from "./reconciler/ReconcileRows.ts";

const follow = Effect.gen(function* () {
  const broker = yield* ConsoleBroker;
  const commits = yield* CommitCoordinator;
  const logger = yield* Logger;
  const changes = yield* broker.runLinesChanges;

  // Swallowing write errors only drops the run's end bound; reads fall back to the next run's start.
  const place = (lines: RunLines) =>
    commits
      .commit(
        ReconcileRows.placeRunLines({
          unitId: Ids.UnitId.make(lines.unitId),
          containerId: lines.containerId,
          generation: lines.generation,
          span: { firstSeq: lines.firstSeq, lastSeq: lines.lastSeq },
        }),
      )
      .pipe(
        Effect.catch((error) =>
          logger.emit(
            "unit.run.lines.unrecorded",
            { unitId: lines.unitId, reason: error._tag },
            "warn",
          ),
        ),
      );

  yield* changes.pipe(Loops.each(place), Background.forkScoped);
});

export const layer = Layer.effectDiscard(follow);
