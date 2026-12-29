import { Access, Backups, Ids } from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Statement } from "effect/sql";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { volumeChanged } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { encodeDestination, integrationOf, type StoredDestination } from "./BackupRecords.ts";

const PolicyRow = Schema.Struct({
  ...Backups.BackupPolicy.fields,
  tiers: Schema.fromJsonString(Backups.BackupTiers),
  destination: Schema.fromJsonString(Backups.BackupDestination),
  createdAt: Schema.DateTimeUtcFromMillis,
});
const encodeTiers = Schema.encodeEffect(Schema.fromJsonString(Backups.BackupTiers));
const VolumeRow = Schema.Struct({ id: Ids.VolumeId, project: Ids.ProjectId });

const selectPolicies = (where: (sql: Query) => Statement.Fragment) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, organisation_id AS "organisationId", name, tiers_json AS tiers,
        destination_json AS destination, revision, created_at AS "createdAt"
      FROM backup_policy WHERE deleted_at IS NULL AND ${where(sql)} ORDER BY name
    `.pipe(Rows.all(PolicyRow)),
  );

export const fetchPolicy = (id: Ids.BackupPolicyId) =>
  Effect.flatMap(
    selectPolicies((sql) => sql`id = ${id}`),
    Rows.firstOr(() => NotFound.make({ resource: id })),
  );

const invalid = (detail: string) => Invalid.make({ code: "invalid_backup_policy", detail });

const segmentsOf = (prefix: string) => Arr.filter(Str.split(prefix, "/"), Str.isNonEmpty);

const overlaps = (a: string, b: string) =>
  Arr.every(Arr.zip(segmentsOf(a), segmentsOf(b)), ([left, right]) => left === right);

const OtherRow = Schema.Struct({
  organisationId: Ids.OrgId,
  name: Schema.String,
  prefix: Schema.String,
});

/** Refuses a bucket and prefix another policy of the node uses, whatever its organisation. */
const refuseOverlap = Effect.fnUntraced(function* (
  org: Ids.OrgId,
  address: string,
  { bucket, prefix }: Extract<StoredDestination, { readonly kind: "s3" }>,
  except: Ids.BackupPolicyId | null,
) {
  const sql = yield* ReadSql;
  const others = yield* sql`
    SELECT p.organisation_id AS "organisationId", p.name, p.destination_json ->> '$.prefix' AS prefix
    FROM backup_policy p JOIN integration i ON i.id = p.destination_integration_id
    WHERE p.deleted_at IS NULL AND p.id IS NOT ${except} AND i.address = ${address}
      AND p.destination_json ->> '$.bucket' = ${bucket}
  `.pipe(Rows.all(OtherRow));
  const clash = others.find((other) => overlaps(other.prefix, prefix));
  if (clash === undefined) return;
  // Another organisation's policy is not named to this one.
  const who =
    clash.organisationId === org ? `Backup policy "${clash.name}"` : "Another backup policy";
  return yield* invalid(
    `${who} already uses this bucket at an overlapping prefix. Use a separate, non-nested prefix for each policy and node.`,
  );
});

const checkPolicy = Effect.fnUntraced(function* (
  org: Ids.OrgId,
  { name, tiers, destination }: Backups.BackupPolicyCreate,
  current: Backups.BackupPolicy | null,
) {
  const sql = yield* ReadSql;
  const except = current?.id ?? null;
  if (!Backups.schedules(tiers)) {
    return yield* invalid(
      "This policy would never back anything up. Keep at least one hourly, daily, weekly or monthly backup. `last` only keeps backups; it never schedules one.",
    );
  }
  const taken = yield* sql`
    SELECT count(*) AS count FROM backup_policy
    WHERE organisation_id = ${org} AND name = ${name} AND deleted_at IS NULL AND id IS NOT ${except}
  `.pipe(Rows.count);
  if (taken > 0) {
    return yield* Conflict.make({
      code: "name_taken",
      detail: `The organisation already has a backup policy named ${name}.`,
    });
  }
  if (destination.kind === "local") return;
  const integration = yield* integrationOf(org, destination.integrationId);
  if (Option.isNone(integration)) {
    return yield* invalid("An S3 destination names an S3 integration of the same organisation.");
  }
  // Policies that already overlap keep running, and can still be edited otherwise.
  const isKept =
    current !== null &&
    (yield* encodeDestination(destination)) === (yield* encodeDestination(current.destination));
  if (!isKept) yield* refuseOverlap(org, integration.value.address, destination, except);
});

const policyChanged = (policy: Backups.BackupPolicy, now: number) => ({
  result: policy,
  events: [
    resourceChanged({
      scope: Access.orgScope(policy.organisationId),
      resourceId: policy.id,
      revision: policy.revision,
      kind: "backup_policy",
      now,
    }),
  ],
});

export const BackupPolicies = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;

  const orgOf = (policy: Ids.BackupPolicyId) =>
    Effect.map(readDb.read(fetchPolicy(policy)), ({ organisationId }) => organisationId);

  const list = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("org.read", { org }),
        selectPolicies((sql) => sql`organisation_id = ${org}`),
      ),
    );

  const create = (principal: Principal, org: Ids.OrgId, input: Backups.BackupPolicyCreate) =>
    authorizer.run(
      principal,
      "org.update",
      { org },
      Effect.fn("BackupPolicies.createBody")(function* (proof) {
        const sql = yield* WriteSql;
        const target = proof.targets.org;
        yield* checkPolicy(target, input, null);
        const id = yield* Ids.make("bpl");
        const now = yield* Clock.currentTimeMillis;
        const tiers = yield* Effect.orDie(encodeTiers(input.tiers));
        const destination = yield* encodeDestination(input.destination);
        yield* sql`
          INSERT INTO backup_policy
            (id, organisation_id, name, tiers_json, destination_json, created_at, updated_at)
          VALUES (${id}, ${target}, ${input.name}, ${tiers}, ${destination}, ${now}, ${now})
        `;
        return yield* Effect.map(fetchPolicy(id), (created) => policyChanged(created, now));
      }),
    );

  const update = Effect.fn("BackupPolicies.update")(function* (
    principal: Principal,
    policy: Ids.BackupPolicyId,
    { revision, ...input }: Backups.BackupPolicyUpdate,
  ) {
    const org = yield* orgOf(policy);
    return yield* authorizer.run(
      principal,
      "backupPolicy.update",
      { org },
      Effect.fn("BackupPolicies.updateBody")(function* () {
        const sql = yield* WriteSql;
        const current = yield* fetchPolicy(policy);
        if (revision !== current.revision) {
          return yield* Conflict.make({
            code: "stale_revision",
            detail: `This backup policy is at revision ${current.revision}. You edited revision ${revision}. Reload before saving.`,
          });
        }
        const next = { ...current, ...input };
        yield* checkPolicy(org, next, current);
        const destination = yield* encodeDestination(next.destination);
        const now = yield* Clock.currentTimeMillis;
        const tiers = yield* Effect.orDie(encodeTiers(next.tiers));
        yield* sql`
          UPDATE backup_policy
          SET name = ${next.name}, tiers_json = ${tiers}, destination_json = ${destination},
            revision = revision + 1, updated_at = ${now}
          WHERE id = ${policy}
        `;
        return yield* Effect.map(fetchPolicy(policy), (saved) => policyChanged(saved, now));
      }),
    );
  });

  /** Its volumes follow `replacement` from then on, or no policy. */
  const remove = Effect.fn("BackupPolicies.delete")(function* (
    principal: Principal,
    policy: Ids.BackupPolicyId,
    replacement: Ids.BackupPolicyId | null,
  ) {
    const org = yield* orgOf(policy);
    return yield* authorizer.run(
      principal,
      "backupPolicy.delete",
      { org },
      Effect.fn("BackupPolicies.deleteBody")(function* (proof) {
        const sql = yield* WriteSql;
        const target = proof.targets.org;
        yield* fetchPolicy(policy);
        if (replacement === policy) return yield* invalid("A policy cannot replace itself.");
        if (replacement !== null) {
          const { organisationId } = yield* fetchPolicy(replacement);
          if (organisationId !== target) return yield* NotFound.make({ resource: replacement });
        }
        const now = yield* Clock.currentTimeMillis;
        const moved = yield* sql`
          UPDATE volume SET backup_policy_id = ${replacement}, revision = revision + 1,
            updated_at = ${now}
          WHERE backup_policy_id = ${policy} AND deleted_at IS NULL
          RETURNING id, project_id AS project
        `.pipe(Rows.all(VolumeRow));
        yield* sql`
          UPDATE backup_policy SET deleted_at = ${now}, updated_at = ${now} WHERE id = ${policy}
        `;
        return {
          result: { reassigned: Arr.map(moved, ({ id }) => id) },
          events: [
            resourceDeleted({ scope: Access.orgScope(target), resourceId: policy, now }),
            ...Arr.map(moved, ({ id, project }) => volumeChanged(project, id, null, now)),
          ],
        };
      }),
    );
  });

  return { list, create, update, delete: remove } as const;
});
