import { type Errors, Ids } from "@alloco/contract";
import { isPrepared, Preparation } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";

import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

/** What somebody may want to do with a volume. */
export type Use =
  | "start"
  | "backUp"
  | "restoreInto"
  | "readFiles"
  | "changeFiles"
  | "runRecipe"
  | "attach"
  | "acceptFiles"
  | "delete"
  | "removeFiles";

const Stored = Schema.Struct({
  id: Ids.VolumeId,
  deleted: Schema.Boolean,
  /** `null` once the allocation is released. */
  preparation: Schema.NullOr(Preparation),
  /** A restore began to replace the files, and nobody has restored or accepted them since. */
  mark: Schema.NullOr(
    Schema.Struct({
      operation: Schema.NullOr(Ids.OperationId),
      safety: Schema.NullOr(Ids.BackupId),
    }),
  ),
  holder: Schema.NullOr(
    Schema.Struct({ operation: Ids.OperationId, kind: Schema.String, running: Schema.Boolean }),
  ),
});
type Stored = typeof Stored.Type;

/** What the engine says about the volume. `unknown` when it did not answer. */
export type Directory = "own" | "missing" | "unknown";

export type Condition = Data.TaggedEnum<{
  Deleting: {};
  /** `running` is false for an operation that waits for somebody to recover it. */
  Busy: NonNullable<Stored["holder"]>;
  Preparing: {};
  HalfRestored: NonNullable<Stored["mark"]>;
  DirectoryMissing: {};
  Unchecked: {};
  Ready: {};
}>;
export const Condition = Data.taggedEnum<Condition>();

/** `fails` is work that is accepted and then fails, so it has no code. */
type Refusal = Errors.ConflictCode | Errors.ValidationCode | "busy" | "not_found" | "fails";
type Cell = "allow" | Refusal;

const TABLE = {
  Deleting: {
    start: "not_found",
    backUp: "not_found",
    restoreInto: "not_found",
    readFiles: "not_found",
    changeFiles: "not_found",
    runRecipe: "not_found",
    attach: "invalid_unit",
    acceptFiles: "not_found",
    delete: "not_found",
    removeFiles: "allow",
  },
  Busy: {
    start: "busy",
    backUp: "busy",
    restoreInto: "busy",
    readFiles: "allow",
    changeFiles: "busy",
    runRecipe: "busy",
    attach: "busy",
    acceptFiles: "busy",
    delete: "busy",
    removeFiles: "volume_in_use",
  },
  Preparing: {
    start: "unit_not_startable",
    backUp: "backup_unavailable",
    restoreInto: "allow",
    readFiles: "path_refused",
    changeFiles: "path_refused",
    runRecipe: "allow",
    attach: "allow",
    acceptFiles: "allow",
    delete: "allow",
    removeFiles: "volume_in_use",
  },
  HalfRestored: {
    start: "volume_incomplete",
    backUp: "volume_incomplete",
    restoreInto: "allow",
    readFiles: "allow",
    changeFiles: "allow",
    runRecipe: "volume_incomplete",
    attach: "volume_incomplete",
    acceptFiles: "allow",
    delete: "allow",
    removeFiles: "volume_in_use",
  },
  DirectoryMissing: {
    start: "unit_not_startable",
    backUp: "fails",
    restoreInto: "fails",
    readFiles: "not_found",
    changeFiles: "fails",
    runRecipe: "fails",
    attach: "allow",
    acceptFiles: "allow",
    delete: "allow",
    removeFiles: "volume_in_use",
  },
  Unchecked: {
    start: "fails",
    backUp: "fails",
    restoreInto: "fails",
    readFiles: "allow",
    changeFiles: "allow",
    runRecipe: "fails",
    attach: "allow",
    acceptFiles: "allow",
    delete: "allow",
    removeFiles: "volume_in_use",
  },
  Ready: {
    start: "allow",
    backUp: "allow",
    restoreInto: "allow",
    readFiles: "allow",
    changeFiles: "allow",
    runRecipe: "allow",
    attach: "allow",
    acceptFiles: "allow",
    delete: "allow",
    removeFiles: "volume_in_use",
  },
} satisfies Record<Condition["_tag"], Record<Use, Cell>>;

/** Every condition that holds. `by` is the operation that asks: its own lock does not stop it. */
export const conditionsOf = (
  stored: Stored,
  directory: Directory,
  by: Ids.OperationId | null,
): Arr.NonEmptyReadonlyArray<Condition> => {
  if (stored.deleted) return [Condition.Deleting()];
  const { holder, mark, preparation } = stored;
  const found = [
    ...(holder === null || holder.operation === by ? [] : [Condition.Busy(holder)]),
    ...(preparation !== null && isPrepared(preparation) ? [] : [Condition.Preparing()]),
    ...(mark === null ? [] : [Condition.HalfRestored(mark)]),
    ...(directory === "missing" ? [Condition.DirectoryMissing()] : []),
    ...(directory === "unknown" ? [Condition.Unchecked()] : []),
  ];
  return Arr.isReadonlyArrayNonEmpty(found) ? found : [Condition.Ready()];
};

export type Answer =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: Refusal; readonly condition: Condition };

/** These look at the volume before they ask for its lock. The others ask for the lock first. */
const LOCK_LATER: ReadonlySet<Use> = new Set(["backUp", "changeFiles"]);

/** What `fails` was accepted before, so any other refusal comes first. */
const orderOf = (use: Use, condition: Condition) => {
  if (TABLE[condition._tag][use] === "fails") return 2;
  return condition._tag === "Busy" && LOCK_LATER.has(use) ? 1 : 0;
};

/** The first refusal, or `allowed` when no condition refuses. */
export const check = (use: Use, conditions: Arr.NonEmptyReadonlyArray<Condition>): Answer => {
  const asked = Arr.sortWith(conditions, (condition) => orderOf(use, condition), Order.Number);
  for (const condition of asked) {
    const code: Cell = TABLE[condition._tag][use];
    if (code !== "allow") return { allowed: false, code, condition };
  }
  return { allowed: true };
};

/** The facts of one volume as JSON, for a statement that already selects volumes. */
const facts = (sql: Query, volume: Statement.Fragment) => sql`(
  SELECT json_object(
    'id', v.id,
    'deleted', json(iif(v.deleted_at IS NULL, 'false', 'true')),
    'preparation', json(coalesce((SELECT preparation_json FROM volume_allocation
      WHERE volume_id = v.id AND released_at IS NULL), 'null')),
    'mark', json(iif(v.interrupted_write IS NULL, 'null', json_object(
      'operation', (SELECT id FROM operation WHERE id = v.interrupted_write ->> '$.operation'),
      'safety', v.restore_safety_id))),
    'holder', json(coalesce((SELECT json_object('operation', o.id, 'kind', o.kind,
        'running', json(iif(o.state = 'running', 'true', 'false')))
      FROM operation_lock l JOIN operation o ON o.id = l.operation_id
      WHERE l.resource_key = 'vol:' || v.id), 'null')))
  FROM volume v WHERE v.id = ${volume})`;

const FactsRow = Schema.Struct({ facts: Schema.fromJsonString(Stored) });

export const stored = Effect.fn("VolumeUse.stored")(function* (
  target: { readonly volume: Ids.VolumeId } | { readonly unit: Ids.UnitId },
) {
  const sql = yield* ReadSql;
  const wanted =
    "volume" in target
      ? sql`volume.id = ${target.volume}`
      : sql`volume.id IN (SELECT volume_id FROM mount WHERE unit_id = ${target.unit})`;
  const rows = yield* sql`
    SELECT ${facts(sql, sql`volume.id`)} AS facts FROM volume WHERE ${wanted} ORDER BY volume.id
  `.pipe(Rows.all(FactsRow), Effect.orDie);
  return Arr.map(rows, (row) => row.facts);
});
