/** Where off-site copies of the `alloco.db` backups go, as the node settings store it. */
import { Ids, System as Wire } from "@alloco/contract";
import { bareOrigin } from "@alloco/core/http/BareOrigin.ts";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { type Destination, isBucket, isKey, prefixed } from "#backups/store/BackupDestination.ts";

export const Target = Schema.Struct({
  ...Wire.SystemBackupS3.fields,
  secret: Ids.SecretVersionId,
});
export type Target = typeof Target.Type;

export const wireOf = (target: Target): Wire.SystemBackupS3 => {
  const { secret: _, ...shown } = target;
  return shown;
};

class TargetInvalid extends Schema.TaggedError<TargetInvalid>()("TargetInvalid", {
  field: Schema.Literals(["endpoint", "bucket", "prefix", "region", "accessKeyId"]),
  problem: Schema.String,
}) {}

const refused = (field: TargetInvalid["field"], problem: string) =>
  TargetInvalid.make({ field, problem });

export const checked = Effect.fn("OffsiteTarget.checked")(function* (given: Wire.SystemBackupS3) {
  const endpoint = bareOrigin(given.endpoint);
  if (endpoint === undefined) {
    return yield* refused(
      "endpoint",
      "is not an HTTP or HTTPS address such as https://s3.example.com, without a path or credentials",
    );
  }
  if (!isBucket(given.bucket)) return yield* refused("bucket", "is not a valid bucket name");
  const prefix = Str.trim(given.prefix).replaceAll(/^\/+|\/+$/gu, "");
  if (prefix !== "" && !isKey(prefix)) {
    return yield* refused(
      "prefix",
      "may only contain letters, digits, dots, dashes and underscores between slashes",
    );
  }
  for (const field of ["region", "accessKeyId"] as const) {
    if (!/^[\x21-\x7e]+$/u.test(given[field])) {
      return yield* refused(field, "cannot contain spaces or control characters");
    }
  }
  const { region, bucket, addressing, accessKeyId } = given;
  return { endpoint, region, bucket, prefix, addressing, accessKeyId };
});

/** Each installation has a folder of its own, so nodes sharing a bucket never prune each other. */
export const folderOf = (prefix: string, installationId: string) =>
  prefixed(prefix, installationId);

export const destinationOf = (
  target: Wire.SystemBackupS3,
  folder: string,
  secretAccessKey: Redacted.Redacted<string>,
): Destination => ({
  kind: "s3",
  endpoint: target.endpoint,
  region: target.region,
  bucket: target.bucket,
  addressing: target.addressing,
  prefix: folder,
  credentials: { accessKeyId: target.accessKeyId, secretAccessKey },
});
