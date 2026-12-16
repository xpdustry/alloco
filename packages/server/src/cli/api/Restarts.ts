import type { Catalog, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as Client from "./Client.ts";
import * as Render from "./Render.ts";
import * as Settings from "./Settings.ts";

export type Place = { readonly unitId: Ids.UnitId } | { readonly projectId: Ids.ProjectId };

/**
 * After a change saved for the next start, names the running servers it left to restart, on
 * stderr. A server that is not running starts with it anyway, so it is never named. Said in text
 * only, as `--json` stays the wire's own, and nothing when the servers cannot be read.
 */
export const note = Effect.fn("Restarts.note")(
  function* (place: Place, reason: Catalog.PendingRestartReason) {
    if (yield* Settings.Json) return;
    const api = yield* Client.connect;
    const units =
      "unitId" in place
        ? [(yield* api.catalog.getUnit({ params: place })).unit]
        : (yield* api.catalog.listUnits({ params: place })).units;
    const waiting = Arr.filter(
      units,
      (unit) => unit.config?.pendingRestartReasons.includes(reason) === true,
    );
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
