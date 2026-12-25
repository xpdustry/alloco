/**
 * Per-organization backup policies (retention tier ladder and destination).
 * Deleting a policy atomically reassigns its volumes to a replacement policy or `null`.
 */
import { Access, Backups, type Events, Ids } from "@alloco/contract";
import { resourceChanged, resourceDeleted } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { NotFound, Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  checkStored,
  overlapRefused,
  type PrefixOverlap,
  refuseOverlap,
  StoredDestination,
} from "./BackupTargets.ts";
import * as Prune from "./store/BackupRetentionPruner.ts";

type Shape = Effect.Success<typeof make>;

export class BackupPolicies extends Context.Service<BackupPolicies, Shape>()(
  "alloco/backups/BackupPolicies",
) {}

const PolicyRow = Schema.Struct({
  id: Ids.BackupPolicyId,
  organisation_id: Ids.OrgId,
  name: Schema.String,
  tiers_json: Schema.fromJsonString(Prune.Tiers),
  destination_json: Schema.fromJsonString(StoredDestination),
  revision: Schema.Int,
  created_at: Schema.Int,
});
const encodeTiers = Schema.encodeEffect(Schema.fromJsonString(Prune.Tiers));
const encodeDestination = Schema.encodeEffect(Schema.fromJsonString(StoredDestination));
const decodeTiers = Schema.decodeUnknownEffect(Prune.Tiers);
const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const decodeDestination = Schema.decodeUnknownEffect(StoredDestination);
const VolumeRow = Schema.Struct({ id: Ids.VolumeId, project_id: Ids.ProjectId });

const policyOf = (row: typeof PolicyRow.Type): Backups.BackupPolicy => ({
  id: row.id,
  organisationId: row.organisation_id,
  name: row.name,
  tiers: row.tiers_json,
  destination: row.destination_json,
  revision: row.revision,
  createdAt: DateTime.makeUnsafe(row.created_at),
});

const selectPolicies = (where: ReturnType<Query["and"]>) =>
  ReadSql.use((sql) =>
    sql`
    SELECT id, organisation_id, name, tiers_json, destination_json, revision, created_at
    FROM backup_policy WHERE deleted_at IS NULL AND ${where} ORDER BY name
  `.pipe(Rows.all(PolicyRow), Effect.map(Arr.map(policyOf))),
  );

export const fetchPolicy = (id: Ids.BackupPolicyId) =>
  ReadSql.use((sql) =>
    Effect.flatMap(selectPolicies(sql.and([sql`id = ${id}`])), ([policy]) =>
      policy === undefined ? Effect.fail(NotFound.make({ resource: id })) : Effect.succeed(policy),
    ),
  );

const invalid = (detail: string) => Invalid.make({ code: "invalid_backup_policy", detail: detail });

const checkInput = Effect.fn("BackupPolicies.checkInput")(function* (
  input: Partial<Backups.BackupPolicyCreate>,
) {
  if (input.name !== undefined && Str.trim(input.name) === "") {
    return yield* invalid("A backup policy has a name.");
  }
  if (input.tiers !== undefined) {
    yield* decodeTiers(input.tiers).pipe(
      Effect.mapError(() => invalid("Tiers keep whole numbers of backups from 0.")),
    );
    if (!Backups.schedules(input.tiers)) {
      return yield* invalid(
        "This policy would never back anything up. Keep at least one hourly, daily, weekly or monthly backup. `last` only keeps backups; it never schedules one.",
      );
    }
  }
  if (input.destination !== undefined) {
    yield* decodeDestination(input.destination).pipe(
      Effect.mapError(() => invalid("The destination is local or an S3 bucket.")),
    );
  }
});

const refuseTakenName = Effect.fn("BackupPolicies.refuseTakenName")(function* (
  org: Ids.OrgId,
  name: string,
  except: Ids.BackupPolicyId | null,
) {
  const sql = yield* ReadSql;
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
});

const policyChanged = (policy: Backups.BackupPolicy, now: number): Events.EventDraft =>
  resourceChanged({
    scope: Access.orgScope(policy.organisationId),
    resourceId: policy.id,
    revision: policy.revision,
    kind: "backup_policy",
    now,
  });

const volumeChanged = (
  volume: { readonly id: Ids.VolumeId; readonly project_id: Ids.ProjectId },
  now: number,
): Events.EventDraft =>
  resourceChanged({
    scope: Access.projectScope(volume.project_id),
    resourceId: volume.id,
    revision: null,
    kind: "volume",
    now,
  });

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;

  /** Maps a prefix overlap error, naming the clashing policy only if the caller can read it. */
  const explainOverlap = (principal: Principal) => (clash: PrefixOverlap) =>
    Effect.flatMap(
      authorizer.evaluate(principal, [
        { action: "org.read", targets: { org: clash.organisationId } },
      ]),
      (seen) => overlapRefused(clash, seen.decisions[0]?.status === "allow"),
    );

  /**
   * Looks up a policy's organization even if deleted so idempotent delete replays still reach the
   * authorizer (while the transaction body still rejects a missing policy).
   */
  const orgOf = (policy: Ids.BackupPolicyId) =>
    readDb.read(
      ReadSql.use((sql) =>
        sql`SELECT organisation_id FROM backup_policy WHERE id = ${policy}`.pipe(
          Rows.oneOr(OrgRow, () => NotFound.make({ resource: policy })),
          Effect.map((row) => row.organisation_id),
        ),
      ),
    );

  const ownPolicy = Effect.fn("BackupPolicies.ownPolicy")(function* (
    org: Ids.OrgId,
    policy: Ids.BackupPolicyId,
  ) {
    const found = yield* fetchPolicy(policy);
    if (found.organisationId !== org) return yield* NotFound.make({ resource: policy });
    return found;
  });

  const list = (principal: Principal, org: Ids.OrgId) =>
    authorizer.read(principal, (viewer) =>
      ReadSql.use((sql) =>
        Effect.andThen(
          viewer.require("org.read", { org }),
          selectPolicies(sql.and([sql`organisation_id = ${org}`])),
        ),
      ),
    );

  const get = (principal: Principal, policy: Ids.BackupPolicyId) =>
    authorizer.read(principal, (viewer) =>
      Effect.tap(fetchPolicy(policy), (found) =>
        viewer.require("org.read", { org: found.organisationId }),
      ),
    );

  const create = (principal: Principal, org: Ids.OrgId, input: Backups.BackupPolicyCreate) =>
    authorizer
      .run(
        principal,
        "org.update",
        { org },
        Effect.fn("BackupPolicies.createBody")(function* (proof) {
          const sql = yield* WriteSql;
          yield* checkInput(input);
          const target = proof.targets.org;
          yield* refuseTakenName(target, input.name, null);
          yield* refuseOverlap(target, input.destination, null);
          const id = yield* Ids.make("bpl");
          const now = yield* Clock.currentTimeMillis;
          const tiers = yield* Effect.orDie(encodeTiers(input.tiers));
          const destination = yield* Effect.orDie(encodeDestination(input.destination));
          yield* sql`
          INSERT INTO backup_policy
            (id, organisation_id, name, tiers_json, destination_json, created_at, updated_at)
          VALUES (${id}, ${target}, ${input.name}, ${tiers}, ${destination}, ${now}, ${now})
        `;
          const policy = yield* fetchPolicy(id);
          return {
            result: policy,
            events: [policyChanged(policy, now)],
          };
        }),
      )
      .pipe(Effect.catchTags({ PrefixOverlap: explainOverlap(principal) }));

  const update = Effect.fn("BackupPolicies.update")(function* (
    principal: Principal,
    policy: Ids.BackupPolicyId,
    input: Backups.BackupPolicyUpdate,
  ) {
    const org = yield* orgOf(policy);
    return yield* authorizer
      .run(
        principal,
        "backupPolicy.update",
        { org },
        Effect.fn("BackupPolicies.updateBody")(function* (proof) {
          const sql = yield* WriteSql;
          yield* checkInput(input);
          const current = yield* ownPolicy(proof.targets.org, policy);
          if (input.revision !== current.revision) {
            return yield* Conflict.make({
              code: "stale_revision",
              detail: `This backup policy is at revision ${current.revision}. You edited revision ${input.revision}. Reload before saving.`,
            });
          }
          const next = { ...current, ...input };
          yield* refuseTakenName(current.organisationId, next.name, policy);
          const destination = yield* Effect.orDie(encodeDestination(next.destination));
          const moved =
            destination !== (yield* Effect.orDie(encodeDestination(current.destination)));
          yield* moved
            ? refuseOverlap(current.organisationId, next.destination, policy)
            : checkStored(current.organisationId, next.destination);
          const now = yield* Clock.currentTimeMillis;
          const tiers = yield* Effect.orDie(encodeTiers(next.tiers));
          yield* sql`
            UPDATE backup_policy
            SET name = ${next.name}, tiers_json = ${tiers}, destination_json = ${destination},
              revision = revision + 1, updated_at = ${now}
            WHERE id = ${policy}
          `;
          const updated = yield* fetchPolicy(policy);
          return {
            result: updated,
            events: [policyChanged(updated, now)],
          };
        }),
      )
      .pipe(Effect.catchTags({ PrefixOverlap: explainOverlap(principal) }));
  });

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
        const current = yield* ownPolicy(proof.targets.org, policy);
        if (replacement === policy) {
          return yield* invalid("A policy cannot replace itself.");
        }
        if (replacement !== null) yield* ownPolicy(current.organisationId, replacement);
        const now = yield* Clock.currentTimeMillis;
        const moved = yield* sql`
            UPDATE volume SET backup_policy_id = ${replacement}, revision = revision + 1,
              updated_at = ${now}
            WHERE backup_policy_id = ${policy} AND deleted_at IS NULL
            RETURNING id, project_id
          `.pipe(Rows.all(VolumeRow));
        yield* sql`
            UPDATE backup_policy
            SET deleted_at = ${now}, updated_at = ${now}
            WHERE id = ${policy}
          `;
        const deleted = resourceDeleted({
          scope: Access.orgScope(current.organisationId),
          resourceId: policy,
          now,
        });
        return {
          result: { reassigned: Arr.map(moved, (volume) => volume.id) },
          events: [deleted, ...Arr.map(moved, (volume) => volumeChanged(volume, now))],
        };
      }),
    );
  });

  return { list, get, create, update, delete: remove } as const;
});

export const layer = Layer.effect(BackupPolicies, make);
