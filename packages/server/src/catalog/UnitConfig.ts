/**
 * Container configuration fingerprinting for `pendingRestart` detection: one hash per section a
 * restart would apply, the live-updatable limits, the pre-start volume-written managed files, and
 * the memory-derived `/tmp` and `/dev/shm` size the container was created with (advisory only).
 */
import { Catalog, Ids, OperationSteps, TemplateSyntax } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Builtins from "./BuiltinVariables.ts";
import * as Environment from "./Environment.ts";

/** The operation step that applies saved limits to a running container. */
const LIMITS_STEP = OperationSteps.UNIT.limits;

const SECTIONS = ["image", "process", "variables", "mounts", "ports", "files"] as const;
type Section = (typeof SECTIONS)[number];

const Fingerprint = Schema.Struct({
  sections: Schema.Struct({
    image: Schema.String,
    process: Schema.String,
    variables: Schema.String,
    mounts: Schema.String,
    ports: Schema.String,
    files: Schema.String,
  }),
  limits: Schema.String,
  written: Schema.Array(Schema.String),
  /** The size derived from memory, and the paths that take it. */
  tmp: Schema.Struct({ bytes: Schema.Int, paths: Schema.Array(Schema.String) }),
});
type Fingerprint = typeof Fingerprint.Type;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeFingerprint = Schema.encodeEffect(Schema.fromJsonString(Fingerprint));
const decodeFingerprint = Schema.decodeUnknownEffect(Schema.fromJsonString(Fingerprint));
const serialize = (fingerprint: Fingerprint) => Effect.orDie(encodeFingerprint(fingerprint));
const parse = (text: string) => Effect.orDie(decodeFingerprint(text));

const hashOf = (value: unknown) =>
  Effect.map(Effect.orDie(encodeJson(value)), (text) => Crypto.sha256Hex(text));

const limitsPart = (limits: Catalog.UnitLimits) =>
  `cpu=${limits.cpuMillis},memory=${limits.memoryMiB},pids=${limits.pidsLimit}`;

const MiB = 1024 * 1024;

/** Computes the `/tmp`, `/var/tmp` and `/dev/shm` size matching `@alloco/runtime/engine/Hardening.ts` (min 64 MiB, or 1/4 of memory floored at 6 MiB). */
const workloadTmpBytes = (memoryMiB: number) =>
  Math.max(64 * MiB, Math.floor(Math.max(memoryMiB * MiB, 6 * MiB) / 4));

const SpecRecord = Schema.Record(Schema.String, Schema.Unknown);
const decodeSpecRecord = Schema.decodeUnknownOption(Schema.fromJsonString(SpecRecord));
const SpecProjection = Schema.Struct({
  env: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  tmpfs: Schema.Struct({ path: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
  shmSizeBytes: Schema.optionalKey(Schema.Int),
});
const decodeSpecProjection = Schema.decodeUnknownOption(Schema.fromJsonString(SpecProjection));

const projectionOf = (json: unknown): typeof SpecProjection.Type =>
  Option.getOrElse(decodeSpecProjection(json), (): typeof SpecProjection.Type => ({}));

const derivedPaths = (json: unknown) => {
  const overrides = projectionOf(json);
  const sized = new Set(
    Arr.map(overrides.tmpfs ?? [], (entry) => entry.path.replace(/(?!^)\/+$/u, "")),
  );
  if (overrides.shmSizeBytes !== undefined) sized.add("/dev/shm");
  return Arr.filter(["/tmp", "/var/tmp", "/dev/shm"], (path) => !sized.has(path));
};

const placeKey = (volume: string, relPath: string) =>
  Crypto.sha256Hex(`${volume}/${relPath}`).slice(0, 32);

const splitSpec = (json: unknown) => {
  const spec = Option.getOrElse(decodeSpecRecord(json), (): typeof SpecRecord.Type => ({}));
  const { image, ...process } = spec;
  return { image: image ?? null, process };
};

const LimitsRow = Schema.Struct({ limits_json: Schema.fromJsonString(Catalog.UnitLimits) });

const byName = Order.mapInput(Order.String, ([key]: readonly [string, string]) => key);

/** Everything the saved configuration puts into a container, in the caller's SQLite snapshot. */
const read = Effect.fn("UnitConfig.read")(function* (unitId: Ids.UnitId) {
  const sql = yield* ReadSql;
  const unit = yield* sql`
    SELECT u.name, u.bridge_ip, s.image_digest, s.spec_json
    FROM unit u LEFT JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unitId}
  `.values;
  const limits = yield* sql`SELECT limits_json FROM unit WHERE id = ${unitId}`.pipe(
    Rows.oneOption(LimitsRow),
    Effect.map(Option.map((row) => row.limits_json)),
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
    SELECT target, kind, executable, content, blob_ref FROM managed_file
    WHERE unit_id = ${unitId} ORDER BY target
  `.values;
  const patches = yield* sql`
    SELECT target, format, entries_json FROM key_patch WHERE unit_id = ${unitId}
    ORDER BY target
  `.values;
  const given = yield* Builtins.read(unitId, "published");
  // Sorted, as a recipe may list the same ports in another order. The server's name is hashed with
  // its process.
  const defaults = Arr.sort(
    Arr.filter(
      Object.entries(Option.match(given, { onNone: () => ({}), onSome: Builtins.valuesOf })),
      ([key]) => key !== Builtins.SERVER,
    ),
    byName,
  );
  const supplied = new Set(Arr.map(variables, (entry) => entry.key));
  const fixed = projectionOf(unit[0]?.[3]).env;
  const fallback = Arr.filter(defaults, ([key]) => !supplied.has(key));
  const environmentBuiltins = Arr.filter(
    fallback,
    ([key]) => fixed == null || !Object.hasOwn(fixed, key),
  );
  const builtins =
    patches.length > 0 || Arr.some(files, (row) => TemplateSyntax.fillsValues(String(row[3])))
      ? fallback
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
  const written = yield* Effect.forEach(
    placed,
    (row) => Effect.map(hashOf([row, builtins]), (hash) => `${placeOf(row)}:${hash}`),
    { concurrency: 1 },
  );
  return {
    unit,
    limits,
    mounts,
    ports,
    variables,
    bound,
    environmentBuiltins,
    patches,
    builtins,
    written: Arr.sort(written, Str.Order),
  };
});

type Saved = Effect.Success<ReturnType<typeof read>>;

const sectionsOf = Effect.fnUntraced(function* (saved: Saved) {
  const [name, bridgeIp, digest, json] = saved.unit[0] ?? [];
  const { image, process } = splitSpec(json);
  const sections: Fingerprint["sections"] = {
    image: yield* hashOf([digest, image]),
    process: yield* hashOf([name, bridgeIp, process]),
    variables: yield* hashOf([saved.variables, saved.environmentBuiltins]),
    mounts: yield* hashOf(saved.mounts),
    ports: yield* hashOf(saved.ports),
    files: yield* hashOf([saved.bound, saved.patches, saved.builtins]),
  };
  return sections;
});

const tmpOf = (saved: Saved, bytes: number) => ({
  bytes,
  paths: derivedPaths(saved.unit[0]?.[3]),
});

const currentOf = Effect.fnUntraced(function* (saved: Saved) {
  const memory = Option.match(saved.limits, { onNone: () => 0, onSome: (l) => l.memoryMiB });
  const current: Fingerprint = {
    sections: yield* sectionsOf(saved),
    limits: Option.match(saved.limits, { onNone: () => "-", onSome: limitsPart }),
    written: saved.written,
    tmp: tmpOf(saved, workloadTmpBytes(memory)),
  };
  return current;
});

/** Computes the full configuration fingerprint for `unitId` inside the caller's SQLite snapshot. */
export const fingerprint = Effect.fn("UnitConfig.fingerprint")(function* (unitId: Ids.UnitId) {
  const saved = yield* read(unitId);
  const current = yield* currentOf(saved);
  return yield* serialize(current);
});

const addsWritten = (was: ReadonlyArray<string>, now: ReadonlyArray<string>) =>
  Arr.some(now, (digest) => !was.includes(digest));

const reasonsOf = (
  changed: (section: Section) => boolean,
  limitsDiffer: boolean,
): ReadonlyArray<Catalog.PendingRestartReason> => [
  ...Arr.filter(SECTIONS, changed),
  ...(limitsDiffer ? (["limits_live_failed"] as const) : []),
];

const staleTmp = (was: Fingerprint, now: Fingerprint): ReadonlyArray<Catalog.RestartNote> => {
  const paths = Arr.filter(was.tmp.paths, (path) => now.tmp.paths.includes(path));
  const sizeMiB = Math.floor(was.tmp.bytes / MiB);
  const nextSizeMiB = Math.floor(now.tmp.bytes / MiB);
  return was.limits !== now.limits || paths.length === 0 || sizeMiB === nextSizeMiB
    ? []
    : [{ code: "tmp_size_stale", paths, sizeMiB, nextSizeMiB }];
};

export interface Difference {
  readonly reasons: ReadonlyArray<Catalog.PendingRestartReason>;
  readonly notes: ReadonlyArray<Catalog.RestartNote>;
}

const between = (was: Fingerprint, now: Fingerprint): Difference => ({
  reasons: reasonsOf(
    (section) =>
      was.sections[section] !== now.sections[section] ||
      (section === "files" && addsWritten(was.written, now.written)),
    was.limits !== now.limits,
  ),
  notes: staleTmp(was, now),
});

/** What a container started as `applied` differs in from the saved configuration. */
export const compare = Effect.fn("UnitConfig.compare")(function* (
  unitId: Ids.UnitId,
  applied: string,
) {
  const was = yield* parse(applied);
  const saved = yield* read(unitId);
  const now = yield* currentOf(saved);
  return between(was, now);
});

/** Whether a restart would change the container; true for one alloco has no record of. */
export const behind = (unitId: Ids.UnitId, applied: string | null) =>
  applied === null
    ? Effect.succeed(true)
    : Effect.map(compare(unitId, applied), (difference) => difference.reasons.length > 0);

const AppliedRow = Schema.Struct({ applied_config: Schema.NullOr(Schema.String) });

const appliedOf = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`SELECT applied_config FROM unit WHERE id = ${unitId}`.pipe(
      Rows.oneOption(AppliedRow),
      Effect.map(Option.flatMap((row) => Option.fromNullishOr(row.applied_config))),
    ),
  );

/** Updates `applied_config` and `applied_limits_json` after the engine applies live limit changes. */
export const recordAppliedLimits = Effect.fn("UnitConfig.recordAppliedLimits")(function* (
  unitId: Ids.UnitId,
) {
  const sql = yield* WriteSql;
  const row = yield* sql`
    SELECT limits_json, applied_config FROM unit WHERE id = ${unitId}
  `.pipe(Rows.oneOption(Schema.Struct({ ...LimitsRow.fields, ...AppliedRow.fields })));
  if (Option.isNone(row) || row.value.applied_config === null) return;
  const recorded = yield* parse(row.value.applied_config);
  const applied = yield* serialize({ ...recorded, limits: limitsPart(row.value.limits_json) });
  yield* sql`
    UPDATE unit SET applied_config = ${applied}, applied_limits_json = limits_json
    WHERE id = ${unitId}
  `;
});

/** Removes a redacted volume file from `applied_config` so re-adding the same file marks a restart needed. */
export const recordRedacted = Effect.fn("UnitConfig.recordRedacted")(function* (
  unitId: Ids.UnitId,
  volume: Ids.VolumeId,
  relPath: string,
) {
  const sql = yield* WriteSql;
  const applied = yield* appliedOf(unitId);
  if (Option.isNone(applied)) return;
  const stored = yield* parse(applied.value);
  const place = `${placeKey(volume, relPath)}:`;
  const kept = Arr.filter(stored.written, (entry) => !entry.startsWith(place));
  if (kept.length === stored.written.length) return;
  const next = yield* serialize({ ...stored, written: kept });
  yield* sql`UPDATE unit SET applied_config = ${next} WHERE id = ${unitId}`;
});

const BehindRow = Schema.Struct({
  limits_json: Schema.fromJsonString(Catalog.UnitLimits),
  applied_config: Schema.String,
});

export const limitsBehind = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT limits_json, applied_config FROM unit
      WHERE id = ${unitId} AND applied_config IS NOT NULL
        AND (observed_unconfirmed = 1 OR observed_state IN ('starting', 'running', 'stopping'))
    `.pipe(
      Rows.oneOption(BehindRow),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: (row) =>
            Effect.map(
              parse(row.applied_config),
              ({ limits }) => limits !== limitsPart(row.limits_json),
            ),
        }),
      ),
    ),
  );

/** Whether an operation still has the unit's saved limits to apply, so none has failed yet. */
export const applyingLimits = (unitId: Ids.UnitId) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM operation o JOIN operation_step s ON s.operation_id = o.id
        WHERE o.scope = 'unit:' || ${unitId} AND o.state = 'running'
          AND s.tag = ${LIMITS_STEP} AND s.state IN ('waiting', 'running')
      `.values,
      (rows) => rows.length > 0,
    ),
  );
