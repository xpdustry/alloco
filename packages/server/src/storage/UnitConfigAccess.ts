import { Access, type Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql";

import type { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { resourceChanged } from "#events/Drafts.ts";

export const readUnitConfig = <A, E>(
  authorizer: Authorizer["Service"],
  principal: Principal,
  unit: Ids.UnitId,
  select: Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  authorizer.read(principal, (viewer) => {
    const allowed = viewer.require("config.read", { scope: Access.unitScope(unit) });
    return Effect.andThen(allowed, select);
  });

export const unitChanged = (unit: Ids.UnitId, now: number) =>
  resourceChanged({
    scope: Access.unitScope(unit),
    resourceId: unit,
    revision: null,
    kind: "unit",
    now,
  });

export const unitOfScope = (scope: Access.Scope) => {
  const place = Access.parseScope(scope);
  return place.kind === "unit"
    ? Effect.succeed(place.id)
    : Effect.die(`a unit scope was authorized, not ${scope}`);
};
