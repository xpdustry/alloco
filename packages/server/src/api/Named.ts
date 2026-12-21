/**
 * Classifies every resource ID field carried in request bodies or queries beside the route target.
 * Contract tests fail if any ID-bearing field is missing from `NAMED`:
 * - `{ seen }`: `Authorizer` verifies the caller can reach the ID before running the handler or
 *   engine check, returning the given validation code identically for hidden and nonexistent IDs.
 * - `target`: evaluated as one of the authorizer's primary targets for the call.
 * - `shared`: start-order dependency validated against the caller's org or shared orgs.
 * - `node`: node-wide recipe catalog or account ID, or any organisation's on a node-admin call.
 * - `filter`: narrows a list to resources the caller can already read.
 * - `cursor`: pagination key compared without lookup.
 */
import type { Errors } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";

import { isReferenced, type Reference } from "#access/References.ts";

export type Admission =
  | { readonly seen: Errors.ValidationCode }
  | "target"
  | "shared"
  | "node"
  | "filter"
  | "cursor";

type Field = `${"body" | "query"}.${string}`;

const UNIT = { seen: "invalid_unit" } as const;
const POLICY = { seen: "invalid_backup_policy" } as const;
const DOMAIN = { seen: "invalid_domain" } as const;

export const NAMED = {
  "access.listMemberships": { "query.scope": "filter" },
  "access.grantMembership": {
    "body.personId": "target",
    "body.scope": "target",
    "body.roleId": "target",
  },
  "access.updateMembership": { "body.scope": "target", "body.roleId": "target" },
  "access.createInvite": {
    "body.scope": "target",
    "body.additionalScopes[]": "target",
    "body.roleId": "target",
  },
  "auth.approvePairing": {
    "body.token.grants[].scope": "target",
    "body.token.grants[].roleId": "target",
  },
  "auth.updatePin": { "body.pin.projectId": "target", "body.pin.unitId": "target" },
  "access.mintToken": { "body.grants[].scope": "target", "body.grants[].roleId": "target" },
  "access.updateToken": { "body.grants[].scope": "target", "body.grants[].roleId": "target" },
  "access.createShare": { "body.scope": "target", "body.receivingOrgId": "target" },
  "access.setRecipePolicy": { "body.allowedRecipeIds[]": "node" },
  // Evaluates each check without mutating; unseen targets return deny identically to nonexistent ones.
  "access.check": {
    "body.checks[].targets.org": "target",
    "body.checks[].targets.project": "target",
    "body.checks[].targets.unit": "target",
    "body.checks[].targets.volume": "target",
    "body.checks[].targets.scope": "target",
    "body.checks[].targets.origin": "target",
    "body.checks[].targets.role": "target",
    "body.checks[].targets.grants[].scope": "target",
    "body.checks[].targets.grants[].roleId": "target",
    "body.checks[].targets.resource": "target",
  },
  "catalog.createUnit": {
    "body.process.buildId": UNIT,
    "body.recipeRevisionId": "node",
    "body.mounts[].volumeId": UNIT,
    "body.startsAfter[]": "shared",
  },
  "catalog.updateUnit": {
    "body.process.buildId": UNIT,
    "body.recipeRevisionId": "node",
    "body.startsAfter[]": "shared",
    "body.mounts[].volumeId": UNIT,
  },
  "catalog.listRecipes": { "query.organisationId": "target" },
  "catalog.listRecipeRevisions": { "query.before": "cursor" },
  "storage.setVolumeBackupPolicy": { "body.backupPolicyId": POLICY },
  "runtime.listUnitRuns": { "query.before": "cursor" },
  "builds.listBuilds": { "query.before": "cursor" },
  "operations.listOperations": { "query.scope": "filter", "query.before": "cursor" },
  "history.listHistory": {
    "query.scope": "filter",
    "query.person": "filter",
    "query.before": "cursor",
  },
  "alerts.listAlerts": { "query.scope": "filter", "query.before": "cursor" },
  "gateway.claimDomain": {
    "body.portId": DOMAIN,
    "body.dnsIntegrationId": DOMAIN,
    "body.routes[].portId": DOMAIN,
  },
  "gateway.updateDomain": { "body.dnsIntegrationId": DOMAIN, "body.routes[].portId": DOMAIN },
  "gateway.setPanelHostname": { "body.dnsIntegrationId": "node" },
  "backups.createBackupPolicy": { "body.destination.integrationId": POLICY },
  "backups.updateBackupPolicy": { "body.destination.integrationId": POLICY },
  "backups.deleteBackupPolicy": { "query.replacement": POLICY },
  // The destination volume is authorized as a primary target alongside the route's backup ID.
  "backups.restoreBackup": { "body.volumeId": "target" },
  "builds.createBuild": {
    "body.integrationId": { seen: "invalid_build_source" },
    "body.argsFrom": { seen: "invalid_build_args" },
  },
} as const satisfies Readonly<Record<string, Readonly<Record<Field, Admission>>>>;

export type Operation = keyof typeof NAMED;

const at = (value: unknown, path: ReadonlyArray<string>): ReadonlyArray<unknown> => {
  const [head, ...rest] = path;
  if (head === undefined) return value === undefined ? [] : [value];
  const array = head.endsWith("[]");
  const key = array ? head.slice(0, -2) : head;
  const field =
    key === "" ? value : Predicate.isObject(value) ? Reflect.get(value, key) : undefined;
  if (!array) return at(field, rest);
  return Arr.isArray(field) ? Arr.flatMap(field, (item) => at(item, rest)) : [];
};

export interface Carried {
  readonly body?: unknown;
  readonly query?: unknown;
}

const fieldsOf = (operation: Operation): ReadonlyArray<readonly [string, Admission]> =>
  Object.entries(NAMED[operation]);

export const referenced = (operation: Operation, carried: Carried): ReadonlyArray<Reference> =>
  Arr.flatMap(fieldsOf(operation), ([field, admission]) => {
    if (typeof admission === "string") return [];
    const [where, ...path] = field.split(".");
    const ids = Arr.filter(at(where === "body" ? carried.body : carried.query, path), isReferenced);
    return Arr.map(ids, (id) => ({ id, code: admission.seen }));
  });
