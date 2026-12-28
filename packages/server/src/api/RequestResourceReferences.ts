import type {
  Backups,
  Builds,
  Catalog,
  Errors,
  Gateway,
  Ids,
  Runtime,
  Sources,
} from "@alloco/contract";
import * as Arr from "effect/Array";

import type { Reference } from "#access/ResourceVisibility.ts";

export type ResourceReferencePolicy =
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
const BUILD_SOURCE = { seen: "invalid_build_source" } as const;
const BUILD_ARGS = { seen: "invalid_build_args" } as const;

export const REQUEST_ID_POLICIES = {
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
  "runtime.deployUnit": {
    "body.source.integrationId": BUILD_SOURCE,
  },
  "runtime.listUnitRuns": { "query.before": "cursor" },
  "builds.listBuilds": { "query.before": "cursor" },
  "operations.listOperations": { "query.scope": "filter", "query.before": "cursor" },
  "history.listHistory": {
    "query.scope": "filter",
    "query.person": "filter",
    "query.before": "cursor",
  },
  "alerts.getNotifications": { "query.orgId": "filter" },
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
  "backups.restoreBackup": { "body.volumeId": "target" },
  "builds.createBuild": {
    "body.integrationId": BUILD_SOURCE,
    "body.argsFrom": BUILD_ARGS,
  },
} as const satisfies Readonly<Record<string, Readonly<Record<Field, ResourceReferencePolicy>>>>;

type HasSeenPolicy<Fields extends Readonly<Record<string, ResourceReferencePolicy>>> =
  Extract<Fields[keyof Fields], { readonly seen: Errors.ValidationCode }> extends never
    ? false
    : true;

export type ReferenceCheckedOperation = {
  readonly [Op in keyof typeof REQUEST_ID_POLICIES]: HasSeenPolicy<
    (typeof REQUEST_ID_POLICIES)[Op]
  > extends true
    ? Op
    : never;
}[keyof typeof REQUEST_ID_POLICIES];

export interface RequestInputs {
  readonly "catalog.createUnit": { readonly body: Catalog.UnitCreate };
  readonly "catalog.updateUnit": { readonly body: Catalog.UnitUpdate };
  readonly "storage.setVolumeBackupPolicy": {
    readonly body: Runtime.VolumeBackupPolicyUpdate;
  };
  readonly "gateway.claimDomain": { readonly body: Gateway.DomainClaim };
  readonly "gateway.updateDomain": { readonly body: Gateway.DomainUpdate };
  readonly "backups.createBackupPolicy": { readonly body: Backups.BackupPolicyCreate };
  readonly "backups.updateBackupPolicy": { readonly body: Backups.BackupPolicyUpdate };
  readonly "backups.deleteBackupPolicy": {
    readonly query: { readonly replacement?: Ids.BackupPolicyId | undefined };
  };
  readonly "builds.createBuild": { readonly body: Builds.BuildCreate };
  readonly "runtime.deployUnit": { readonly body: Sources.DeployRequest };
}

const optionalReference = (
  id: Reference["id"] | null | undefined,
  code: Errors.ValidationCode,
): ReadonlyArray<Reference> => (id === undefined || id === null ? [] : [{ id, code }]);

const EXTRACTORS: {
  readonly [Op in ReferenceCheckedOperation]: (
    inputs: RequestInputs[Op],
  ) => ReadonlyArray<Reference>;
} = {
  "catalog.createUnit": ({ body }) => [
    ...optionalReference(body.process?.buildId, UNIT.seen),
    ...Arr.flatMap(body.mounts ?? [], (mount): ReadonlyArray<Reference> =>
      "volumeId" in mount ? [{ id: mount.volumeId, code: UNIT.seen }] : [],
    ),
  ],
  "catalog.updateUnit": ({ body }) => [
    ...optionalReference(body.process?.buildId, UNIT.seen),
    ...Arr.map(body.mounts ?? [], (mount): Reference => ({ id: mount.volumeId, code: UNIT.seen })),
  ],
  "storage.setVolumeBackupPolicy": ({ body }) =>
    optionalReference(body.backupPolicyId, POLICY.seen),
  "gateway.claimDomain": ({ body }) => [
    { id: body.portId, code: DOMAIN.seen },
    ...optionalReference(body.dnsIntegrationId, DOMAIN.seen),
    ...Arr.map(body.routes ?? [], (route): Reference => ({ id: route.portId, code: DOMAIN.seen })),
  ],
  "gateway.updateDomain": ({ body }) => [
    ...optionalReference(body.dnsIntegrationId, DOMAIN.seen),
    ...Arr.map(body.routes ?? [], (route): Reference => ({ id: route.portId, code: DOMAIN.seen })),
  ],
  "backups.createBackupPolicy": ({ body }) =>
    body.destination.kind === "s3"
      ? [{ id: body.destination.integrationId, code: POLICY.seen }]
      : [],
  "backups.updateBackupPolicy": ({ body }) =>
    body.destination?.kind === "s3"
      ? [{ id: body.destination.integrationId, code: POLICY.seen }]
      : [],
  "backups.deleteBackupPolicy": ({ query }) => optionalReference(query.replacement, POLICY.seen),
  "builds.createBuild": ({ body }) => [
    ...optionalReference(body.integrationId, BUILD_SOURCE.seen),
    ...optionalReference(body.argsFrom, BUILD_ARGS.seen),
  ],
  "runtime.deployUnit": ({ body: { source } }) =>
    source?.kind === "git"
      ? optionalReference(source.integrationId ?? undefined, BUILD_SOURCE.seen)
      : [],
};

export const extractResourceReferences = <Op extends ReferenceCheckedOperation>(
  operation: Op,
  inputs: RequestInputs[Op],
): ReadonlyArray<Reference> => EXTRACTORS[operation](inputs);
