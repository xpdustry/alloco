/**
 * Container configuration fingerprinting for `pendingRestart` detection. Tracks three segments:
 * container-spec hash, live-updatable limits, and pre-start volume-written managed files.
 * Memory-derived `/tmp` and `/dev/shm` sizes belong to the spec hash because Docker cannot update
 * them in place.
 */
import { Catalog, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as Crypto from "#crypto/Crypto.ts";
import * as Rows from "#store/Rows.ts";

import * as Environment from "./Environment.ts";

const encodeRows = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const PART = " ";

const limitsPart = (limits: Catalog.UnitLimits) =>
  `cpu=${limits.cpuMillis},memory=${limits.memoryMiB},pids=${limits.pidsLimit}`;

const MiB = 1024 * 1024;

/** Computes `/tmp`, `/var/tmp`, `/run`, and `/dev/shm` size matching `engine/Hardening.ts` (min 64 MiB, or 1/4 of memory floored at Docker's 6 MiB). */
const workloadTmpBytes = (memoryMiB: number) =>
  Math.max(64 * MiB, Math.floor(Math.max(memoryMiB * MiB, 6 * MiB) / 4));

const partsOf = (fingerprint: string) => {
  const [hash = "", limits = "", written = ""] = fingerprint.split(PART);
  return { hash, limits, written: written === "" ? [] : written.split(",") };
};

const joined = (parts: ReturnType<typeof partsOf>) =>
  `${parts.hash}${PART}${parts.limits}${PART}${Arr.join(parts.written, ",")}`;

const withLimits = (applied: string, limits: Catalog.UnitLimits) =>
  joined({ ...partsOf(applied), limits: limitsPart(limits) });

const runsLimits = (applied: string, limits: Catalog.UnitLimits) =>
  partsOf(applied).limits === limitsPart(limits);

const placeKey = (volume: string, relPath: string) =>
  Crypto.sha256Hex(`${volume}/${relPath}`).slice(0, 32);

/**
 * Returns true if a running container with `applied` needs a restart to match `now`.
 * Dropped volume-written files do not trigger a restart unless re-added after `recordRedacted`.
 */
export const behind = (applied: string | null, now: string) => {
  if (applied === null) return true;
  const was = partsOf(applied);
  const will = partsOf(now);
  return (
    was.hash !== will.hash ||
    was.limits !== will.limits ||
    Arr.some(will.written, (digest) => !was.written.includes(digest))
  );
};

const LimitsRow = Schema.Struct({
  limits_json: Schema.fromJsonString(Catalog.UnitLimits),
  applied_config: Schema.NullOr(Schema.String),
});

/** Updates `applied_config` and `applied_limits_json` after Docker applies live limit changes. */
export const recordAppliedLimits = Effect.fn("UnitConfig.recordAppliedLimits")(function* (
  unitId: Ids.UnitId,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`
    SELECT limits_json, applied_config FROM units WHERE id = ${unitId}
  `.pipe(Rows.oneOption(LimitsRow));
  if (Option.isNone(row) || row.value.applied_config === null) return;
  const applied = withLimits(row.value.applied_config, row.value.limits_json);
  yield* sql`
    UPDATE units SET applied_config = ${applied}, applied_limits_json = limits_json
    WHERE id = ${unitId}
  `;
});

/** Removes a redacted volume file from `applied_config` so re-adding the same file marks a restart needed. */
export const recordRedacted = Effect.fn("UnitConfig.recordRedacted")(function* (
  unitId: Ids.UnitId,
  volume: Ids.VolumeId,
  relPath: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`SELECT applied_config FROM units WHERE id = ${unitId}`.pipe(
    Rows.oneOption(Schema.Struct({ applied_config: Schema.NullOr(Schema.String) })),
  );
  if (Option.isNone(row) || row.value.applied_config === null) return;
  const parts = partsOf(row.value.applied_config);
  const place = `${placeKey(volume, relPath)}:`;
  const written = Arr.filter(parts.written, (entry) => !entry.startsWith(place));
  if (written.length === parts.written.length) return;
  yield* sql`UPDATE units SET applied_config = ${joined({ ...parts, written })} WHERE id = ${unitId}`;
});

const BehindRow = Schema.Struct({
  limits_json: Schema.fromJsonString(Catalog.UnitLimits),
  applied_config: Schema.String,
});

export const limitsBehind = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT limits_json, applied_config FROM units
      WHERE id = ${unitId} AND applied_config IS NOT NULL
        AND (observed_unconfirmed = 1 OR observed_state IN ('starting', 'running', 'stopping'))
    `.pipe(
      Rows.oneOption(BehindRow),
      Effect.map(
        Option.match({
          onNone: () => false,
          onSome: (row) => !runsLimits(row.applied_config, row.limits_json),
        }),
      ),
    ),
  );

/** Computes the full configuration fingerprint for `unitId` inside the caller's SQLite snapshot. */
export const fingerprint = Effect.fn("UnitConfig.fingerprint")(function* (unitId: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
  const unit = yield* sql`
    SELECT u.name, u.bridge_ip, s.image_digest, s.spec_json
    FROM units u LEFT JOIN effective_specs s ON s.id = u.desired_spec_id
    WHERE u.id = ${unitId}
  `.values;
  const limits = yield* sql`SELECT limits_json FROM units WHERE id = ${unitId}`.pipe(
    Rows.oneOption(Schema.Struct({ limits_json: Schema.fromJsonString(Catalog.UnitLimits) })),
  );
  // Matches `ContainerSpec.readInputs` mount selection.
  const mounts = yield* sql`
    SELECT m.volume_id, m.target, m.read_only, v.share_group_gid,
      json_extract(a.preparation_json, '$.engineVolume')
    FROM mounts m
    JOIN volumes v ON v.id = m.volume_id AND v.deleted_at IS NULL
    JOIN volume_allocations a ON a.volume_id = v.id AND a.released_at IS NULL
    WHERE m.unit_id = ${unitId} ORDER BY m.target
  `.values;
  const ports = yield* sql`
    SELECT p.container_port, p.protocol, c.host_port
    FROM unit_ports p JOIN port_claims c ON c.port_id = p.id
    WHERE p.unit_id = ${unitId} ORDER BY p.container_port, p.protocol
  `.values;
  const environment = yield* Environment.read(unitId);
  const variables = Environment.effective(environment);
  const files = yield* sql`
    SELECT target, kind, executable, templated, content, blob_ref FROM managed_files
    WHERE unit_id = ${unitId} ORDER BY target
  `.values;
  const patches = yield* sql`
    SELECT target, format, entries_json FROM key_patches WHERE unit_id = ${unitId}
    ORDER BY target
  `.values;
  const builtins = (yield* templated(unitId)) ? yield* builtinsOf(unitId) : null;
  // Volume-backed managed files are matched against the deepest mount (last in sorted order).
  const placeOf = (row: ReadonlyArray<unknown>) => {
    const target = String(row[0]);
    return Option.getOrUndefined(
      Option.map(
        Arr.findLast(mounts, (mount) => target.startsWith(`${String(mount[1])}/`)),
        (mount) => placeKey(String(mount[0]), target.slice(String(mount[1]).length + 1)),
      ),
    );
  };
  const bound = Arr.filter(files, (row) => placeOf(row) === undefined);
  const placed = Arr.filter(files, (row) => placeOf(row) !== undefined);
  const tmp = Option.map(limits, (row) => workloadTmpBytes(row.limits_json.memoryMiB));
  const text = yield* Effect.orDie(
    encodeRows([unit, Option.getOrNull(tmp), mounts, ports, variables, bound, patches, builtins]),
  );
  const written = yield* Effect.forEach(
    placed,
    (row) =>
      Effect.map(
        Effect.orDie(encodeRows([row, builtins])),
        (text) => `${placeOf(row)}:${Crypto.sha256Hex(text)}`,
      ),
    { concurrency: 1 },
  );
  return joined({
    hash: Crypto.sha256Hex(text),
    limits: Option.match(limits, {
      onNone: () => "-",
      onSome: (row) => limitsPart(row.limits_json),
    }),
    written: Arr.sort(written, Str.Order),
  });
});

const templated = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`
      SELECT (SELECT count(*) FROM managed_files WHERE unit_id = ${unitId} AND templated = 1)
        + (SELECT count(*) FROM key_patches WHERE unit_id = ${unitId}) AS count
    `.pipe(
      Rows.count,
      Effect.map((count) => count > 0),
    ),
  );

/** Reads template built-ins not already hashed (project name and primary domain, matching `Domains.primaryDomain`). */
const builtinsOf = Effect.fn("UnitConfig.builtinsOf")(function* (unitId: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
  const project = yield* sql`
    SELECT p.name FROM units u JOIN projects p ON p.id = u.project_id WHERE u.id = ${unitId}
  `.values;
  const domain = yield* sql`
    SELECT d.hostname FROM domain_claims d JOIN unit_ports p ON p.id = d.port_id
    WHERE p.unit_id = ${unitId} AND d.kind = 'http' ORDER BY d.created_at, d.id LIMIT 1
  `.values;
  return [project, domain];
});
