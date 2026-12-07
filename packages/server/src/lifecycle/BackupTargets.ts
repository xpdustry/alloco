/**
 * Backup destination storage and live resolution.
 * Local destinations always resolve to the node's own backup directory; S3 destinations reference
 * an organization integration whose credentials decrypt per call.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import type { Destination } from "#backup-store/Destination.ts";
import { Invalid } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";

export const DEFAULT_BACKUPS_DIR = "/srv/alloco/backups";

export const StoredDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local") }),
  Schema.Struct({
    kind: Schema.Literal("s3"),
    integrationId: Ids.IntegrationId,
    bucket: Schema.String,
    region: Schema.String,
    prefix: Schema.String,
    addressing: Schema.Literals(["path", "virtual"]),
  }),
]);
export type StoredDestination = typeof StoredDestination.Type;

export const NODE_LOCAL: StoredDestination = { kind: "local" };

const IntegrationRow = Schema.Struct({
  kind: Schema.String,
  address: Schema.String,
  access_key_id: Schema.NullOr(Schema.String),
  credential_secret_version_id: Schema.NullOr(Ids.SecretVersionId),
});

const integrationOf = (org: Ids.OrgId, id: Ids.IntegrationId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT kind, address, access_key_id, credential_secret_version_id FROM integrations
      WHERE id = ${id} AND organisation_id = ${org}
    `.pipe(Rows.oneOption(IntegrationRow)),
  );

const invalid = (detail: string) => Invalid.make({ code: "invalid_backup_policy", detail: detail });

const segmentsOfPrefix = (prefix: string) =>
  Arr.filter(Str.split(prefix, "/"), (part) => part !== "");

const overlaps = (a: string, b: string) => {
  const [short, long] = [segmentsOfPrefix(a), segmentsOfPrefix(b)].toSorted(
    (x, y) => x.length - y.length,
  );
  return Arr.every(short ?? [], (part, index) => long?.[index] === part);
};

export class PrefixOverlap extends Schema.TaggedError<PrefixOverlap>()("PrefixOverlap", {
  organisationId: Ids.OrgId,
  policyName: Schema.String,
  prefix: Schema.String,
}) {}

export const overlapRefused = (clash: PrefixOverlap, named: boolean) => {
  const where = clash.prefix === "" ? "at its root" : `at prefix "${clash.prefix}"`;
  return invalid(
    named
      ? `Backup policy "${clash.policyName}" already uses this bucket ${where}, which overlaps this prefix. Use a separate, non-nested prefix for each policy and node.`
      : "Another backup policy already uses this bucket at an overlapping prefix. Use a separate, non-nested prefix for each policy and node.",
  );
};

const OtherPolicyRow = Schema.Struct({
  organisation_id: Ids.OrgId,
  name: Schema.String,
  destination_json: Schema.fromJsonString(StoredDestination),
  address: Schema.NullOr(Schema.String),
});

export const checkStored = Effect.fn("BackupTargets.checkStored")(function* (
  org: Ids.OrgId,
  stored: StoredDestination,
) {
  if (stored.kind === "local") return;
  const row = yield* integrationOf(org, stored.integrationId);
  if (Option.isNone(row) || row.value.kind !== "s3") {
    return yield* invalid("An S3 destination names an S3 integration of the same organisation.");
  }
  return row.value.address;
});

/**
 * Rejects setting an S3 destination whose bucket+prefix overlaps any other policy on the node
 * (across all organizations, excluding `except`). Enforced only on destination writes so existing
 * overlapping policies keep running and remain editable for non-destination fields.
 */
export const refuseOverlap = Effect.fn("BackupTargets.refuseOverlap")(function* (
  org: Ids.OrgId,
  stored: StoredDestination,
  except: Ids.BackupPolicyId | null,
) {
  const address = yield* checkStored(org, stored);
  if (stored.kind === "local") return;
  const others = yield* SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT p.organisation_id, p.name, p.destination_json, i.address FROM backup_policies p
      LEFT JOIN integrations i ON i.id = p.destination_integration_id
      WHERE p.deleted_at IS NULL AND p.destination_json ->> '$.kind' = 's3'
        AND (${except} IS NULL OR p.id <> ${except})
    `.pipe(Rows.all(OtherPolicyRow)),
  );
  for (const other of others) {
    const there = other.destination_json;
    if (
      there.kind === "s3" &&
      other.address === address &&
      there.bucket === stored.bucket &&
      overlaps(there.prefix, stored.prefix)
    ) {
      return yield* PrefixOverlap.make({
        organisationId: other.organisation_id,
        policyName: other.name,
        prefix: there.prefix,
      });
    }
  }
});

/** Resolves stored destinations to live backends, decrypting credentials per call outside transactions. */
export const resolver = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  return Effect.fn("BackupTargets.resolve")(function* (
    stored: StoredDestination,
    org: Ids.OrgId,
    backupsDir: string,
  ) {
    if (stored.kind === "local") {
      const local: Destination = { kind: "local", root: backupsDir };
      return local;
    }
    const found = yield* readDb.read(integrationOf(org, stored.integrationId));
    const row = Option.getOrNull(found);
    if (
      row?.kind !== "s3" ||
      row.access_key_id === null ||
      row.credential_secret_version_id === null
    ) {
      return yield* invalid(
        "The backup destination's S3 integration is gone or has no credential.",
      );
    }
    const secretAccessKey = yield* secrets.decryptVersion(row.credential_secret_version_id);
    const s3: Destination = {
      kind: "s3",
      endpoint: row.address,
      region: stored.region,
      bucket: stored.bucket,
      addressing: stored.addressing,
      prefix: stored.prefix,
      credentials: { accessKeyId: row.access_key_id, secretAccessKey },
    };
    return s3;
  });
});
