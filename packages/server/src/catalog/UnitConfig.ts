/**
 * What a container was started with, as one hash per section a restart would apply. Comparing it with
 * the saved configuration tells what is waiting for a restart. Changing what goes into a hash marks
 * every running server as changed.
 */
import { Catalog, Ids, OperationSteps, TemplateSyntax } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Builtins from "./BuiltinVariables.ts";
import * as Environment from "./Environment.ts";

const SECTIONS = ["image", "process", "variables", "mounts", "ports", "files"] as const;

const Fingerprint = Schema.Struct({
  sections: Schema.Record(Schema.Literals(SECTIONS), Schema.String),
  limits: Schema.String,
  /** Managed files on a volume, as `<place>:<hash>`: a start writes them there. */
  written: Schema.Array(Schema.String),
  /** The size derived from memory, and the paths that take it. */
  tmp: Schema.Struct({ bytes: Schema.Int, paths: Schema.Array(Schema.String) }),
});
const FingerprintJson = Schema.fromJsonString(Fingerprint);
const encodeFingerprint = Schema.encodeEffect(FingerprintJson);
const decodeFingerprint = Schema.decodeEffect(FingerprintJson);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const hashOf = (value: unknown) =>
  Effect.map(Effect.orDie(encodeJson(value)), (text) => Crypto.sha256Hex(text));

const limitsPart = (limits: Catalog.UnitLimits) =>
  `cpu=${limits.cpuMillis},memory=${limits.memoryMiB},pids=${limits.pidsLimit}`;

const MiB = 1024 * 1024;

/** The size `@alloco/runtime/engine/Policy.ts` gives each of `DERIVED` that the process does not size. */
const derivedBytes = (memoryMiB: number) =>
  Math.max(64 * MiB, Math.floor(Math.max(memoryMiB * MiB, 6 * MiB) / 4));
const DERIVED = ["/tmp", "/var/tmp", "/dev/shm"];

const Overrides = Schema.Struct({
  env: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  tmpfs: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
  shmSizeBytes: Schema.optionalKey(Schema.Int),
});

const SavedRow = Schema.Struct({
  name: Schema.String,
  bridgeIp: Schema.NullOr(Schema.String),
  digest: Schema.NullOr(Schema.String),
  spec: Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
  overrides: Schema.fromJsonString(Overrides),
  limits: Schema.fromJsonString(Catalog.UnitLimits),
});

/** Where a file lies on a volume, without naming it. */
const placeKey = (volume: string, relPath: string) =>
  Crypto.sha256Hex(`${volume}/${relPath}`).slice(0, 32);

const placeIn = (mounts: ReadonlyArray<ReadonlyArray<unknown>>, target: string) => {
  // Sorted by target, so the last match is the deepest mount.
  const mount = mounts.findLast(([, path]) => target.startsWith(`${String(path)}/`));
  return mount === undefined
    ? undefined
    : placeKey(String(mount[0]), target.slice(String(mount[1]).length + 1));
};

/** The built-in variables, sorted: a recipe may list the same ports in another order. */
const builtinsOf = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
  const given = yield* Builtins.read(unitId, "published");
  const values = Option.match(given, { onNone: () => ({}), onSome: Builtins.valuesOf });
  // The server's name is hashed with its process.
  const named = Object.entries(values).filter(([key]) => key !== Builtins.SERVER);
  return Arr.sortWith(named, ([key]) => key, Order.String);
});

const filesOf = Effect.fnUntraced(function* (
  unitId: Ids.UnitId,
  mounts: ReadonlyArray<ReadonlyArray<unknown>>,
  builtins: ReadonlyArray<readonly [string, string]>,
) {
  const sql = yield* ReadSql;
  const files = yield* sql`
    SELECT target, kind, executable, content, blob_ref FROM managed_file
    WHERE unit_id = ${unitId} ORDER BY target
  `.values;
  const patches = yield* sql`
    SELECT target, format, entries_json FROM key_patch WHERE unit_id = ${unitId}
    ORDER BY target
  `.values;
  const areFilled =
    patches.length > 0 || files.some((row) => TemplateSyntax.fillsValues(String(row[3])));
  const filling = areFilled ? builtins : null;
  const placed = files.map((row) => ({ row, place: placeIn(mounts, String(row[0])) }));
  const bound = placed.filter(({ place }) => place === undefined).map(({ row }) => row);
  const written = yield* Effect.forEach(
    placed.filter(({ place }) => place !== undefined),
    ({ place, row }) => Effect.map(hashOf([row, filling]), (hash) => `${place}:${hash}`),
    { concurrency: 1 },
  );
  return { hash: yield* hashOf([bound, patches, filling]), written: written.toSorted() };
});

/** The fingerprint of a container started now, in the caller's SQLite snapshot. */
const current = Effect.fn("UnitConfig.current")(function* (unitId: Ids.UnitId) {
  const sql = yield* ReadSql;
  const { bridgeIp, digest, limits, name, overrides, spec } = yield* sql`
    SELECT u.name, u.bridge_ip AS bridgeIp, u.limits_json AS limits, s.image_digest AS digest,
      coalesce(s.spec_json, '{}') AS spec, coalesce(s.spec_json, '{}') AS overrides
    FROM unit u LEFT JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unitId}
  `.pipe(Rows.one(SavedRow));
  // The mounts `ContainerSpec.readInputs` picks.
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
  const given = yield* builtinsOf(unitId);
  const builtins = given.filter(([key]) => !variables.some((entry) => entry.key === key));
  const fixed = overrides.env ?? {};
  const files = yield* filesOf(unitId, mounts, builtins);
  const { image = null, ...process } = spec;
  const sized = new Set([
    ...(overrides.tmpfs ?? []).map(({ path }) => path.replace(/(?!^)\/+$/u, "")),
    ...(overrides.shmSizeBytes === undefined ? [] : ["/dev/shm"]),
  ]);
  return {
    sections: {
      image: yield* hashOf([digest, image]),
      process: yield* hashOf([name, bridgeIp, process]),
      variables: yield* hashOf([variables, builtins.filter(([key]) => !Object.hasOwn(fixed, key))]),
      mounts: yield* hashOf(mounts),
      ports: yield* hashOf(ports),
      files: files.hash,
    },
    limits: limitsPart(limits),
    written: files.written,
    tmp: {
      bytes: derivedBytes(limits.memoryMiB),
      paths: DERIVED.filter((path) => !sized.has(path)),
    },
  };
});

/** What a container started now records as its `applied_config`. */
export const fingerprint = (unitId: Ids.UnitId) =>
  Effect.flatMap(current(unitId), (now) => Effect.orDie(encodeFingerprint(now)));

/** What a container started as `applied` differs in from the saved configuration. */
export const compare = Effect.fn("UnitConfig.compare")(function* (
  unitId: Ids.UnitId,
  applied: string,
) {
  const was = yield* Effect.orDie(decodeFingerprint(applied));
  const now = yield* current(unitId);
  const writesNew = now.written.some((file) => !was.written.includes(file));
  const limitsDiffer = was.limits !== now.limits;
  const reasons: ReadonlyArray<Catalog.PendingRestartReason> = [
    ...SECTIONS.filter(
      (section) =>
        was.sections[section] !== now.sections[section] || (section === "files" && writesNew),
    ),
    ...(limitsDiffer ? (["limits_live_failed"] as const) : []),
  ];
  const paths = was.tmp.paths.filter((path) => now.tmp.paths.includes(path));
  const sizeMiB = Math.floor(was.tmp.bytes / MiB);
  const nextSizeMiB = Math.floor(now.tmp.bytes / MiB);
  const notes: ReadonlyArray<Catalog.RestartNote> =
    limitsDiffer || paths.length === 0 || sizeMiB === nextSizeMiB
      ? []
      : [{ code: "tmp_size_stale", paths, sizeMiB, nextSizeMiB }];
  return { reasons, notes };
});

/** Whether a restart would change the container; true for one alloco has no record of. */
export const behind = (unitId: Ids.UnitId, applied: string | null) =>
  applied === null
    ? Effect.succeed(true)
    : Effect.map(compare(unitId, applied), ({ reasons }) => reasons.length > 0);

const AppliedRow = Schema.Struct({
  applied: FingerprintJson,
  limits: Schema.fromJsonString(Catalog.UnitLimits),
});

const appliedOf = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT applied_config AS applied, limits_json AS limits FROM unit
      WHERE id = ${unitId} AND applied_config IS NOT NULL
    `.pipe(Rows.oneOption(AppliedRow), Effect.map(Option.getOrUndefined)),
  );

/** Records that the engine took the saved limits without a restart. */
export const recordAppliedLimits = Effect.fn("UnitConfig.recordAppliedLimits")(function* (
  unitId: Ids.UnitId,
) {
  const sql = yield* WriteSql;
  const row = yield* appliedOf(unitId);
  if (row === undefined) return;
  const next = { ...row.applied, limits: limitsPart(row.limits) };
  const applied = yield* Effect.orDie(encodeFingerprint(next));
  yield* sql`
    UPDATE unit SET applied_config = ${applied}, applied_limits_json = limits_json
    WHERE id = ${unitId}
  `;
});

/** Forgets a file removed from a volume, so managing the same one again needs a restart. */
export const recordRedacted = Effect.fn("UnitConfig.recordRedacted")(function* (
  unitId: Ids.UnitId,
  volume: Ids.VolumeId,
  relPath: string,
) {
  const sql = yield* WriteSql;
  const row = yield* appliedOf(unitId);
  if (row === undefined) return;
  const place = `${placeKey(volume, relPath)}:`;
  const written = row.applied.written.filter((file) => !file.startsWith(place));
  const applied = yield* Effect.orDie(encodeFingerprint({ ...row.applied, written }));
  yield* sql`UPDATE unit SET applied_config = ${applied} WHERE id = ${unitId}`;
});

/** Whether the unit's container still runs with older limits. */
export const limitsBehind = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT applied_config AS applied, limits_json AS limits FROM unit
      WHERE id = ${unitId} AND applied_config IS NOT NULL
        AND (observed_unconfirmed = 1 OR observed_state IN ('starting', 'running', 'stopping'))
    `.pipe(
      Rows.all(AppliedRow),
      Effect.map(Arr.some(({ applied, limits }) => applied.limits !== limitsPart(limits))),
    ),
  );

/** Whether an operation still has the unit's saved limits to apply, so none has failed yet. */
export const applyingLimits = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM operation o JOIN operation_step s ON s.operation_id = o.id
        WHERE o.scope = 'unit:' || ${unitId} AND o.state = 'running'
          AND s.tag = ${OperationSteps.UNIT.limits} AND s.state IN ('waiting', 'running')
      `.values,
      (rows) => rows.length > 0,
    ),
  );
