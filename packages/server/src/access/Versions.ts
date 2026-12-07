/**
 * Version pins for single-use approvals: snapshots mutable columns of rows named in policy checks
 * so concurrent edits invalidate pending approvals. Units and projects include `variables_seq` so
 * variable edits also invalidate pending approvals. IDs come strictly from authorized checks, never
 * from raw request payloads.
 */
import { Access, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Rows from "#store/Rows.ts";

import * as CanonicalRequest from "./CanonicalRequest.ts";

export const PINS: { readonly [P in Ids.Prefix]?: readonly [table: string, columns: string] } = {
  org: ["organisations", "revision, deleted_at"],
  per: ["persons", "username, disabled_at, deactivated_at"],
  rol: ["roles", "revision, deleted_at"],
  mem: ["memberships", "role_id, scope"],
  inv: ["invites", "used_at, withdrawn_at"],
  shr: ["shares", "revoked_at"],
  prj: ["projects", "revision, variables_seq, deleted_at"],
  unt: ["units", "revision, variables_seq, deleted_at"],
  vol: ["volumes", "revision, restore_safety_id, deleted_at"],
  bpl: ["backup_policies", "revision, deleted_at"],
  int: ["integrations", "revision"],
  mfl: ["managed_files", "revision"],
  var: ["variables", "revision"],
  prt: ["unit_ports", "container_port, protocol, http"],
  dom: ["domain_claims", "hostname, dns_integration_id, origin_lock"],
  bak: ["backups", "state"],
  bld: ["builds", "outcome, cancel_requested_at, image_removed_at"],
  upl: ["uploads", "offset_bytes, completed_at"],
  op: ["operations", "state, finished_at"],
};

const BY_PREFIX: Readonly<Record<string, readonly [string, string] | undefined>> = PINS;

const pinOf = (id: string) => BY_PREFIX[id.slice(0, id.lastIndexOf("_"))];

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
