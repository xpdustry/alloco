/**
 * `UnitConfig.fingerprint` as alloco stored it before per-section fingerprints, with the former template flag set to 1,
 * so tests can put an upgraded node's rows back in that form.
 */
import { Catalog, type Ids } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Environment from "@alloco/server/catalog/Environment.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as Rows from "@alloco/server/store/Rows.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

const encodeRows = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const PART = " ";

const limitsPart = (limits: Catalog.UnitLimits) =>
  `cpu=${limits.cpuMillis},memory=${limits.memoryMiB},pids=${limits.pidsLimit}`;

const MiB = 1024 * 1024;

/** Computes `/tmp`, `/var/tmp`, `/run`, and `/dev/shm` size matching `@alloco/runtime/engine/Hardening.ts` (min 64 MiB, or 1/4 of memory floored at 6 MiB). */
const workloadTmpBytes = (memoryMiB: number) =>
  Math.max(64 * MiB, Math.floor(Math.max(memoryMiB * MiB, 6 * MiB) / 4));

const joined = (parts: { hash: string; limits: string; written: ReadonlyArray<string> }) =>
  `${parts.hash}${PART}${parts.limits}${PART}${Arr.join(parts.written, ",")}`;

const placeKey = (volume: string, relPath: string) =>
  Crypto.sha256Hex(`${volume}/${relPath}`).slice(0, 32);

export const of = Effect.fn("TestLegacyFingerprint.of")(function* (unitId: Ids.UnitId) {
  const sql = yield* ReadSql;
  const unit = yield* sql`
    SELECT u.name, u.bridge_ip, s.image_digest, s.spec_json
    FROM unit u LEFT JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unitId}
  `.values;
  const limits = yield* sql`SELECT limits_json FROM unit WHERE id = ${unitId}`.pipe(
    Rows.oneOption(Schema.Struct({ limits_json: Schema.fromJsonString(Catalog.UnitLimits) })),
  );
  // Matches `ContainerSpec.readInputs` mount selection.
  const mounts = yield* sql`
    SELECT m.volume_id, m.target, m.read_only, v.share_group_gid,
      json_extract(a.preparation_json, '$.engineVolume')
    FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    WHERE m.unit_id = ${unitId} ORDER BY m.target
  `.values;
  const ports = yield* sql`
    SELECT p.container_port, p.protocol, c.host_port
    FROM unit_port p JOIN port_claim c ON c.port_id = p.id
    WHERE p.unit_id = ${unitId} ORDER BY p.container_port, p.protocol
  `.values;
  const environment = yield* Environment.read(unitId);
  const variables = Environment.effective(environment);
  const files = yield* sql`
    SELECT target, kind, executable, 1, content, blob_ref FROM managed_file
    WHERE unit_id = ${unitId} ORDER BY target
  `.values;
  const patches = yield* sql`
    SELECT target, format, entries_json FROM key_patch WHERE unit_id = ${unitId}
    ORDER BY target
  `.values;
  const builtins =
    Arr.some(files, (row) => String(row[4]).includes("{{")) || patches.length > 0
      ? yield* builtinsOf(unitId)
      : null;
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

/** Reads template built-ins not already hashed (project name and primary domain, matching `Domains.primaryDomain`). */
const builtinsOf = Effect.fn("TestLegacyFingerprint.builtinsOf")(function* (unitId: Ids.UnitId) {
  const sql = yield* ReadSql;
  const project = yield* sql`
    SELECT p.name FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${unitId}
  `.values;
  const domain = yield* sql`
    SELECT d.hostname FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE p.unit_id = ${unitId} AND d.kind = 'http' ORDER BY d.created_at, d.id LIMIT 1
  `.values;
  return [project, domain];
});
