/**
 * Version pins for single-use approvals: snapshots mutable columns of rows named in policy checks
 * so concurrent edits invalidate pending approvals. Units and projects include `variables_seq` so
 * variable edits also invalidate pending approvals. IDs come strictly from authorized checks, never
 * from raw request payloads.
 */
import { Access, type Ids } from "@alloco/contract";
import { IdPrefixes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import * as CanonicalRequest from "./CanonicalRequest.ts";

export const PINS: { readonly [P in Ids.Prefix]?: readonly [table: string, columns: string] } = {
  org: ["organisation", "revision, deleted_at"],
  per: ["person", "username, disabled_at, deactivated_at"],
  rol: ["role", "revision, deleted_at"],
  mem: ["membership", "role_id, scope"],
  inv: ["invite", "used_at, withdrawn_at"],
  shr: ["share", "revoked_at"],
  prj: ["project", "revision, variables_seq, deleted_at"],
  unt: ["unit", "revision, variables_seq, deleted_at"],
  vol: ["volume", "revision, restore_safety_id, deleted_at"],
  bpl: ["backup_policy", "revision, deleted_at"],
  int: ["integration", "revision"],
  mfl: ["managed_file", "revision"],
  var: ["variable", "revision"],
  prt: ["unit_port", "container_port, protocol, http"],
  dom: ["domain_claim", "hostname, dns_integration_id, origin_lock"],
  bak: ["backup", "state"],
  bld: ["build", "outcome, cancel_requested_at, image_removed_at"],
  upl: ["upload", "offset_bytes, completed_at"],
  op: ["operation", "state, finished_at"],
};

const isPinned = (prefix: string): prefix is keyof typeof PINS => Object.hasOwn(PINS, prefix);

const pinOf = (id: string) => {
  const prefix = IdPrefixes.prefixOf(id);
  return isPinned(prefix) ? PINS[prefix] : undefined;
};

const scopeId = (scope: Access.Scope | undefined) =>
  scope === undefined ? undefined : Access.parseScope(scope).id;

/**
 * Extracts sorted, unique pinnable target IDs from `checks`.
 * Excludes `targets.grants` because role edits take effect dynamically on grants.
 */
export const targetsOf = (checks: ReadonlyArray<Access.Check>): ReadonlyArray<string> => {
  const ids = Arr.flatMap(checks, ({ targets }) =>
    Arr.filter(
      [
        targets.org,
        targets.project,
        targets.unit,
        targets.volume,
        targets.role,
        targets.resource,
        scopeId(targets.scope),
        scopeId(targets.origin),
      ],
      (id): id is string => id !== undefined && pinOf(id) !== undefined,
    ),
  );
  return Arr.sort(Arr.dedupe(ids), Order.String);
};

const PinRow = Schema.Struct({ pin: Schema.String });

export const read = Effect.fn("Versions.read")(function* (ids: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient;
  const pins: Record<string, string | null> = {};
  for (const id of ids) {
    const found = pinOf(id);
    if (found === undefined) continue;
    const [table, columns] = found;
    const row = yield* sql`
      SELECT json_array(${sql.literal(columns)}) AS pin FROM ${sql(table)} WHERE id = ${id}
    `.pipe(Rows.oneOption(PinRow));
    pins[id] = Option.match(row, { onNone: () => null, onSome: ({ pin }) => pin });
  }
  return yield* CanonicalRequest.encode(pins);
});
