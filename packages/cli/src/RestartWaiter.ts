import { type Catalog, type Ids, OperationWaits } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as Client from "./ApiClient.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";

export type Place = { readonly unitId: Ids.UnitId } | { readonly projectId: Ids.ProjectId };

/**
 * Only warn about running servers that need a restart for this particular change. Skip the
 * extra read for JSON output. A failed read must never turn a successful edit into a failure.
 */
export const note = Effect.fn("Restarts.note")(
  function* (place: Place, reason: Catalog.PendingRestartReason) {
    if (yield* Settings.Json) return;
    const api = yield* Client.connect;
    const units =
      "unitId" in place
        ? [(yield* api.catalog.getUnit({ params: place })).unit]
        : (yield* api.catalog.listUnits({ params: place })).units;
    const waiting = OperationWaits.awaitingRestart(units, reason);
    const [only] = waiting;
    if (only === undefined) return;
    yield* Render.err(
      waiting.length === 1
        ? `note: restart to apply: alloco unit restart ${only.id}`
        : `note: restart each to apply: ${Arr.join(
            Arr.map(waiting, (unit) => `${unit.id} (${unit.name})`),
            ", ",
          )}`,
    );
  },
  (effect) => Effect.ignore(effect),
);
