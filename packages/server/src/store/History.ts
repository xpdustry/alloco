import { Access, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { WriteSql } from "#store/WriteSql.ts";

export type DetailValue = string | number | boolean | null;
export type Detail = Readonly<Record<string, DetailValue>>;

const encodeDetail = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]),
    ),
  ),
);

export type Target =
  | { readonly kind: "node" }
  | { readonly kind: "org"; readonly id: Ids.OrgId }
  | {
      readonly kind: "project";
      readonly id: Ids.ProjectId;
      readonly orgId?: Ids.OrgId | undefined;
    }
  | { readonly kind: "unit"; readonly id: Ids.UnitId }
  | {
      readonly kind: "scope";
      readonly scope: Events.EventScope;
      readonly org: Ids.OrgId | null;
      readonly project: Ids.ProjectId | null;
      readonly unit: Ids.UnitId | null;
    };

const scopeOf = (target: Target): Events.EventScope => {
  switch (target.kind) {
    case "node":
      return Access.NODE_SCOPE;
    case "org":
      return Access.orgScope(target.id);
    case "project":
      return Access.projectScope(target.id);
    case "unit":
      return Access.unitScope(target.id);
    case "scope":
      return target.scope;
  }
};

/** Persist a history entry in the current write transaction and return its `history.appended` event draft. */
export const append = Effect.fn("History.append")(function* (entry: {
  readonly target: Target;
  readonly actor: string;
  readonly verb: HistoryVerbs.Verb;
  readonly detail: string | Detail;
  readonly at: number;
  readonly operationId?: Ids.OperationId | null | undefined;
  readonly scope?: Events.EventScope | undefined;
}) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("aud");
  const detail =
    typeof entry.detail === "string"
      ? entry.detail
      : yield* Effect.orDie(encodeDetail(entry.detail));
  const operationId = entry.operationId ?? null;
  const { target } = entry;
  switch (target.kind) {
    case "unit":
      yield* sql`
        INSERT INTO history_entry
          (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
        SELECT ${id}, ${entry.at}, p.organisation_id, u.project_id, u.id, ${entry.actor},
          ${entry.verb}, ${detail}, ${operationId}
        FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${target.id}
      `;
      break;
    case "project":
      if (target.orgId !== undefined) {
        yield* sql`
          INSERT INTO history_entry
            (id, at, organisation_id, project_id, actor, verb, detail_json, operation_id)
          VALUES (${id}, ${entry.at}, ${target.orgId}, ${target.id}, ${entry.actor},
            ${entry.verb}, ${detail}, ${operationId})
        `;
      } else {
        yield* sql`
          INSERT INTO history_entry
            (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
          SELECT ${id}, ${entry.at}, p.organisation_id, p.id, NULL, ${entry.actor},
            ${entry.verb}, ${detail}, ${operationId}
          FROM project p WHERE p.id = ${target.id}
        `;
      }
      break;
    case "org":
      yield* sql`
        INSERT INTO history_entry (id, at, organisation_id, actor, verb, detail_json, operation_id)
        VALUES (${id}, ${entry.at}, ${target.id}, ${entry.actor}, ${entry.verb}, ${detail},
          ${operationId})
      `;
      break;
    case "node":
      yield* sql`
        INSERT INTO history_entry (id, at, organisation_id, actor, verb, detail_json, operation_id)
        VALUES (${id}, ${entry.at}, NULL, ${entry.actor}, ${entry.verb}, ${detail}, ${operationId})
      `;
      break;
    case "scope":
      yield* sql`
        INSERT INTO history_entry
          (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json, operation_id)
        VALUES (${id}, ${entry.at}, ${target.org}, ${target.project}, ${target.unit},
          ${entry.actor}, ${entry.verb}, ${detail}, ${operationId})
      `;
      break;
  }
  return {
    type: "history.appended",
    at: DateTime.makeUnsafe(entry.at),
    scope: entry.scope ?? scopeOf(target),
    resourceId: id,
    revision: null,
    data: { entryId: id },
  } as const satisfies Events.EventDraft;
});
