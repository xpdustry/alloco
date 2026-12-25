import { Access, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { Authorizer, Viewer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Environment from "#catalog/Environment.ts";
import type { CommitBody } from "#store/Commit.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

export const readUnitConfig = <A, E>(
  authorizer: Authorizer["Service"],
  principal: Principal,
  unit: Ids.UnitId,
  select: Effect.Effect<A, E, ReadSql>,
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

export interface ConfigNeed {
  readonly action: "config.read" | "secret.reveal";
  readonly targets: { readonly scope: Access.UnitScope | Access.ProjectScope };
}

export const runUnitConfig = <A, E>(
  authorizer: Authorizer["Service"],
  principal: Principal,
  unit: Ids.UnitId,
  body: (unit: Ids.UnitId) => CommitBody<A, E>,
  additional: (
    viewer: Viewer,
    unit: Ids.UnitId,
  ) => Effect.Effect<ReadonlyArray<ConfigNeed>, SqlError.SqlError, ReadSql> = () =>
    Effect.succeed([]),
) => {
  const edit = { action: "config.write", targets: { scope: Access.unitScope(unit) } } as const;
  return authorizer.runNeeding(
    principal,
    (viewer) => Effect.map(additional(viewer, unit), Arr.prepend(edit)),
    () => body(unit),
  );
};

const ProjectRow = Schema.Struct({ project_id: Ids.ProjectId });

/**
 * What naming `names` in a template of `unit` takes of its project: reading the project's settings
 * for a project variable, and revealing its secrets for a project secret. A server variable of the
 * same name does not lift this, as the server's own settings could remove it later.
 */
export const projectNeeds = Effect.fn("UnitConfigAccess.projectNeeds")(function* (
  unit: Ids.UnitId,
  project: ReadonlyArray<Environment.Entry>,
  names: ReadonlyArray<string>,
) {
  const named = Arr.filter(project, ({ key }) => names.includes(key));
  if (named.length === 0) return [];
  const sql = yield* ReadSql;
  const { project_id: owner } = yield* sql`
    SELECT project_id FROM unit WHERE id = ${unit}
  `.pipe(Rows.one(ProjectRow));
  const targets = { scope: Access.projectScope(owner) };
  const reads: ConfigNeed = { action: "config.read", targets };
  const reveals: ConfigNeed = { action: "secret.reveal", targets };
  return Environment.secretsOf(named).length > 0 ? [reads, reveals] : [reads];
});
