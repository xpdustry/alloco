import { Access, type Errors, IdPrefixes, type Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type Statement } from "effect/sql";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";

import type * as Policy from "./AccessPolicy.ts";

interface ReferenceSpec {
  readonly findScope: (sql: Query, id: string) => Statement.Statement<unknown>;
  readonly extraRead: ((scope: Access.Scope) => Policy.Check | undefined) | null;
}

const REFERENCE_REGISTRY = {
  org: {
    findScope: (sql, id) => sql`
      SELECT 'org:' || id AS scope FROM organisation WHERE id = ${id} AND deleted_at IS NULL`,
    extraRead: null,
  },
  unt: {
    findScope: (sql, id) => sql`
      SELECT 'unit:' || id AS scope FROM unit WHERE id = ${id} AND deleted_at IS NULL`,
    extraRead: null,
  },
  bld: {
    findScope: (sql, id) =>
      sql`SELECT 'project:' || project_id AS scope FROM build WHERE id = ${id}`,
    extraRead: (scope) => {
      const place = Access.parseScope(scope);
      return place.kind === "project"
        ? { action: "build.list", targets: { project: place.id } }
        : undefined;
    },
  },
  vol: {
    findScope: (sql, id) => sql`
      SELECT 'project:' || project_id AS scope FROM volume WHERE id = ${id} AND deleted_at IS NULL`,
    extraRead: null,
  },
  int: {
    findScope: (sql, id) => sql`
      SELECT 'org:' || organisation_id AS scope FROM integration WHERE id = ${id}`,
    extraRead: null,
  },
  bpl: {
    findScope: (sql, id) => sql`
      SELECT 'org:' || organisation_id AS scope FROM backup_policy
      WHERE id = ${id} AND deleted_at IS NULL`,
    extraRead: null,
  },
  prt: {
    findScope: (sql, id) => sql`SELECT 'unit:' || unit_id AS scope FROM unit_port WHERE id = ${id}`,
    extraRead: null,
  },
} as const satisfies Partial<Readonly<Record<Ids.Prefix, ReferenceSpec>>>;

type Prefix = keyof typeof REFERENCE_REGISTRY;

export type Referenced = Ids.Id<Prefix>;

export interface Reference {
  readonly id: Referenced;
  readonly code?: Errors.ValidationCode;
}

const isPrefix = (prefix: string): prefix is Prefix => Object.hasOwn(REFERENCE_REGISTRY, prefix);

const ScopeRow = Schema.Struct({ scope: Access.Scope });

const allowed = (viewer: Policy.Viewer, check: Policy.Check | undefined) =>
  check === undefined
    ? Effect.succeed(false)
    : Effect.map(viewer.decide(check), (decision) => decision.status === "allow");

export const seen = Effect.fn("References.seen")(function* (
  viewer: Policy.Viewer,
  { id, code }: Reference,
) {
  const sql = yield* ReadSql;
  const prefix = IdPrefixes.prefixOf(id);
  const spec = isPrefix(prefix) ? REFERENCE_REGISTRY[prefix] : undefined;
  const found =
    spec === undefined
      ? Option.none()
      : yield* spec.findScope(sql, id).pipe(Rows.oneOption(ScopeRow));
  const extraRead = spec?.extraRead ?? null;
  const readable =
    Option.isSome(found) &&
    (yield* viewer.reach(found.value.scope)) !== "none" &&
    (extraRead === null || (yield* allowed(viewer, extraRead(found.value.scope))));
  if (!readable) {
    return yield* code === undefined
      ? NotFound.make({ resource: id })
      : Invalid.make({ code, detail: `${id} was not found.` });
  }
});
