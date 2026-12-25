import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type * as Catalog from "./Catalog.ts";
import * as Ids from "./Ids.ts";

export const FINISHED: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "cancelled",
  "needs_attention",
]);

const isOperationId = Schema.is(Ids.OperationId);

export const operationNamed = (answer: unknown) => {
  if (Predicate.hasProperty(answer, "operationId") && isOperationId(answer.operationId)) {
    return Option.some(answer.operationId);
  }
  return Predicate.hasProperty(answer, "id") && isOperationId(answer.id)
    ? Option.some(answer.id)
    : Option.none();
};

export const awaitsRestart = (unit: Catalog.Unit, reason?: Catalog.PendingRestartReason) =>
  unit.config?.pendingRestart === true &&
  (reason === undefined || unit.config.pendingRestartReasons.includes(reason));

export const awaitingRestart = (
  units: ReadonlyArray<Catalog.Unit>,
  reason: Catalog.PendingRestartReason,
) => Arr.filter(units, (unit) => awaitsRestart(unit, reason));
