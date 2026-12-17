/**
 * Container configuration fingerprinting for `pendingRestart` detection: one hash per section a
 * restart would apply, the live-updatable limits, the pre-start volume-written managed files, and
 * the memory-derived `/tmp` and `/dev/shm` size the container was created with (advisory only).
 *
 * A `unit.applied_config` that does not start with `{` was stored by an earlier alloco as
 * `<hash> <limits> <written>`, one hash over every section and that derived size. It converts to
 * the current form once the hash is reproduced from the saved configuration and a memory limit the
 * container could have started with.
 */
import { Catalog, Ids, TemplateSyntax } from "@alloco/contract";
import { OperationSteps } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as Crypto from "#crypto/Crypto.ts";
import * as Rows from "#store/Rows.ts";

import * as Environment from "./Environment.ts";
import { recipeAt } from "./RecipeRevisions.ts";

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

interface Legacy {
  readonly hash: string;
  readonly limits: string;
  readonly written: ReadonlyArray<string>;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeFingerprint = Schema.encodeEffect(Schema.fromJsonString(Fingerprint));
const decodeFingerprint = Schema.decodeUnknownEffect(Schema.fromJsonString(Fingerprint));

const hashOf = (value: unknown) =>
  Effect.map(Effect.orDie(encodeJson(value)), (text) => Crypto.sha256Hex(text));

const LEGACY_PART = " ";

type Stored =
  | { readonly _tag: "current"; readonly fingerprint: Fingerprint }
  | { readonly _tag: "legacy"; readonly legacy: Legacy };

const asCurrent = (fingerprint: Fingerprint): Stored => ({ _tag: "current", fingerprint });

const parse = (text: string): Effect.Effect<Stored> => {
  if (Str.startsWith("{")(text)) {
    return Effect.map(Effect.orDie(decodeFingerprint(text)), asCurrent);
  }
  const [hash = "", limits = "", written = ""] = text.split(LEGACY_PART);
  const legacy: Legacy = { hash, limits, written: written === "" ? [] : written.split(",") };
  return Effect.succeed({ _tag: "legacy", legacy });
};

const serialize = (stored: Stored) =>
  stored._tag === "current"
    ? Effect.orDie(encodeFingerprint(stored.fingerprint))
    : Effect.succeed(
        Arr.join(
          [stored.legacy.hash, stored.legacy.limits, Arr.join(stored.legacy.written, ",")],
          LEGACY_PART,
        ),
      );

const limitsPart = (limits: Catalog.UnitLimits) =>
  `cpu=${limits.cpuMillis},memory=${limits.memoryMiB},pids=${limits.pidsLimit}`;

const memoryIn = (limits: string) => {
  const found = /memory=(\d+)/u.exec(limits)?.[1];
  return found === undefined ? [] : [Number(found)];
};

const MiB = 1024 * 1024;

/** Computes the `/tmp`, `/var/tmp` and `/dev/shm` size matching `engine/Hardening.ts` (min 64 MiB, or 1/4 of memory floored at Docker's 6 MiB). */
const workloadTmpBytes = (memoryMiB: number) =>
  Math.max(64 * MiB, Math.floor(Math.max(memoryMiB * MiB, 6 * MiB) / 4));

const SpecFacts = Schema.Record(Schema.String, Schema.Unknown);
const decodeSpec = Schema.decodeUnknownOption(Schema.fromJsonString(SpecFacts));
const Overrides = Schema.Struct({
  tmpfs: Schema.Struct({ path: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
  shmSizeBytes: Schema.optionalKey(Schema.Int),
});
const decodeOverrides = Schema.decodeUnknownOption(Overrides);

/** The paths whose size follows the memory limit: those the spec does not size itself. */
const derivedPaths = (spec: Readonly<Record<string, unknown>>) => {
  const overrides = Option.getOrElse(decodeOverrides(spec), (): typeof Overrides.Type => ({}));
  const sized = new Set(
    Arr.map(overrides.tmpfs ?? [], (entry) => entry.path.replace(/(?!^)\/+$/u, "")),
  );
  if (overrides.shmSizeBytes !== undefined) sized.add("/dev/shm");
  return Arr.filter(["/tmp", "/var/tmp", "/dev/shm"], (path) => !sized.has(path));
};

const placeKey = (volume: string, relPath: string) =>
  Crypto.sha256Hex(`${volume}/${relPath}`).slice(0, 32);

const specOf = (json: unknown) =>
  Option.getOrElse(decodeSpec(json), (): typeof SpecFacts.Type => ({}));

/** The image's reference, apart from every other process setting. */
const splitSpec = (spec: Readonly<Record<string, unknown>>) => {
  const { image, ...process } = spec;
  return { image: image ?? null, process };
};

const LimitsRow = Schema.Struct({ limits_json: Schema.fromJsonString(Catalog.UnitLimits) });

/** Reads template built-ins not already hashed (project name and primary domain, matching `Domains.primaryDomain`). */
const builtinsOf = Effect.fn("UnitConfig.builtinsOf")(function* (unitId: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
  const project = yield* sql`
    SELECT p.name FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${unitId}
  `.values;
  const domain = yield* sql`
    SELECT d.hostname FROM domain_claim d JOIN unit_port p ON p.id = d.port_id
    WHERE p.unit_id = ${unitId} AND d.kind = 'http'
    ORDER BY d.primary_at IS NULL, d.primary_at DESC, d.created_at, d.id LIMIT 1
  `.values;
  return [project, domain];
});

const Revision = Schema.Struct({ recipe_revision_id: Ids.RecipeRevisionId });

/** Published names can change even when a recipe update keeps every numeric binding. */
const publishedNames = Effect.fn("UnitConfig.publishedNames")(function* (
  unit: Ids.UnitId,
  ports: ReadonlyArray<ReadonlyArray<unknown>>,
) {
  if (ports.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  const revision = yield* sql`
    SELECT s.recipe_revision_id FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.id = ${unit} AND s.recipe_revision_id IS NOT NULL
  `.pipe(Rows.oneOption(Revision));
  if (Option.isNone(revision)) return [];
  const declared = yield* recipeAt(revision.value.recipe_revision_id).pipe(
    Effect.map((recipe) => recipe.ports),
    Effect.catchTags({ RecipeInvalid: () => Effect.succeed([]) }),
  );
  return Arr.flatMap(ports, ([number, protocol, host]) =>
    Arr.filterMap(declared, (port) =>
      port.containerPort === number && port.protocol === protocol
        ? Result.succeed([TemplateSyntax.portBuiltin(port.name), String(host)] as const)
        : Result.failVoid,
    ),
  );
});

/** Everything the saved configuration puts into a container, in the caller's SQLite snapshot. */
const read = Effect.fn("UnitConfig.read")(function* (unitId: Ids.UnitId) {
  const sql = yield* SqlClient.SqlClient;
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
  const legacyBuiltins = yield* builtinsOf(unitId);
  const project = legacyBuiltins[0]?.[0]?.[0];
  const domain = legacyBuiltins[1]?.[0]?.[0];
  const namedPorts = yield* publishedNames(unitId, ports);
  const defaults: ReadonlyArray<readonly [string, unknown]> = [
    ["ALLOCO_PROJECT", project],
    ...(typeof domain === "string" ? [["ALLOCO_DOMAIN", domain] as const] : []),
    ...(typeof domain === "string" && !domain.startsWith("*.")
      ? [["ALLOCO_URL", `https://${domain}`] as const]
      : []),
    ...namedPorts,
  ];
  const supplied = new Set(Arr.map(variables, (entry) => entry.key));
  const fixed = specOf(unit[0]?.[3])["env"];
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
    legacyBuiltins,
    environmentBuiltins,
    patches,
    builtins,
    written: Arr.sort(written, Str.Order),
  };
});

type Saved = Effect.Success<ReturnType<typeof read>>;

const sectionsOf = Effect.fnUntraced(function* (saved: Saved) {
  const [name, bridgeIp, digest, json] = saved.unit[0] ?? [];
  const { image, process } = splitSpec(specOf(json));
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
  paths: derivedPaths(specOf(saved.unit[0]?.[3])),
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
  return yield* Effect.orDie(encodeFingerprint(current));
});

/**
 * Converts a legacy fingerprint if the saved configuration reproduces its hash with the tmpfs size
 * its memory limit gives, the saved limit's, or one of `sizes`. A match proves the sections unchanged.
 */
const converted = Effect.fnUntraced(function* (
  legacy: Legacy,
  saved: Saved,
  sizes: ReadonlyArray<number> = [],
) {
  const candidates: ReadonlyArray<number> = [
    ...Arr.map(
      [
        ...memoryIn(legacy.limits),
        ...Option.match(saved.limits, { onNone: () => [], onSome: (l) => [l.memoryMiB] }),
      ],
      workloadTmpBytes,
    ),
    ...sizes,
  ];
  for (const bytes of Arr.dedupe(candidates)) {
    // The legacy encoding, field for field: changing it strands every stored legacy fingerprint.
    const hash = yield* hashOf([
      saved.unit,
      bytes,
      saved.mounts,
      saved.ports,
      saved.variables,
      Arr.map(saved.bound, ([target, kind, executable, content, blob]) => [
        target,
        kind,
        executable,
        1,
        content,
        blob,
      ]),
      saved.patches,
      saved.builtins === null ? null : saved.legacyBuiltins,
    ]);
    if (hash !== legacy.hash) continue;
    const current: Fingerprint = {
      sections: yield* sectionsOf(saved),
      limits: legacy.limits,
      written: legacy.written,
      tmp: tmpOf(saved, bytes),
    };
    return Option.some(current);
  }
  return Option.none<Fingerprint>();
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

const SpecRow = Schema.Struct({ image_digest: Schema.String, spec_json: Schema.String });

/**
 * A legacy hash that cannot be reproduced says something changed but not what: the specs name the
 * image and process, and `process` stands for any other section.
 */
const legacyDifference = Effect.fnUntraced(function* (
  unitId: Ids.UnitId,
  legacy: Legacy,
  saved: Saved,
) {
  const sql = yield* SqlClient.SqlClient;
  const applied = yield* sql`
    SELECT s.image_digest, s.spec_json FROM unit u
    JOIN effective_spec s ON s.id = u.applied_spec_id WHERE u.id = ${unitId}
  `.pipe(Rows.oneOption(SpecRow));
  const [, , digest, json] = saved.unit[0] ?? [];
  const now = splitSpec(specOf(json));
  const was = Option.map(applied, (row) => ({
    digest: row.image_digest,
    ...splitSpec(specOf(row.spec_json)),
  }));
  const image = Option.exists(was, (w) => w.digest !== digest || w.image !== now.image);
  const before = yield* hashOf(Option.getOrNull(Option.map(was, (w) => w.process)));
  const process = !image || before !== (yield* hashOf(now.process));
  const files = addsWritten(legacy.written, saved.written);
  const limits = Option.match(saved.limits, { onNone: () => "-", onSome: limitsPart });
  const difference: Difference = {
    reasons: reasonsOf(
      (section) =>
        (section === "image" && image) ||
        (section === "process" && process) ||
        (section === "files" && files),
      legacy.limits !== limits,
    ),
    notes: [],
  };
  return difference;
});

/** What a container started as `applied` differs in from the saved configuration. */
export const compare = Effect.fn("UnitConfig.compare")(function* (
  unitId: Ids.UnitId,
  applied: string,
) {
  const stored = yield* parse(applied);
  const saved = yield* read(unitId);
  if (stored._tag === "current") {
    const now = yield* currentOf(saved);
    return between(stored.fingerprint, now);
  }
  const was = yield* converted(stored.legacy, saved);
  if (Option.isNone(was)) return yield* legacyDifference(unitId, stored.legacy, saved);
  const now = yield* currentOf(saved);
  return between(was.value, now);
});

/** Whether a restart would change the container; true for one alloco has no record of. */
export const behind = (unitId: Ids.UnitId, applied: string | null) =>
  applied === null
    ? Effect.succeed(true)
    : Effect.map(compare(unitId, applied), (difference) => difference.reasons.length > 0);

const AppliedRow = Schema.Struct({ applied_config: Schema.NullOr(Schema.String) });

const appliedOf = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT applied_config FROM unit WHERE id = ${unitId}`.pipe(
      Rows.oneOption(AppliedRow),
      Effect.map(Option.flatMap((row) => Option.fromNullishOr(row.applied_config))),
    ),
  );

/** Converts `stored` if it is legacy and still reproducible. */
const upgraded = Effect.fnUntraced(function* (
  unitId: Ids.UnitId,
  stored: Stored,
  sizes?: ReadonlyArray<number>,
) {
  if (stored._tag === "current") return stored;
  const saved = yield* read(unitId);
  const found = yield* converted(stored.legacy, saved, sizes);
  return Option.match(found, { onNone: () => stored, onSome: asCurrent });
});

const LegacyRow = Schema.Struct({ id: Ids.UnitId, applied_config: Schema.String });

const legacyRows = SqlClient.SqlClient.use((sql) =>
  sql`
    SELECT id, applied_config FROM unit
    WHERE deleted_at IS NULL AND applied_config NOT LIKE '{%'
  `.pipe(Rows.all(LegacyRow)),
);

/** The units whose stored fingerprint an earlier alloco wrote. */
export const legacyUnits = Effect.map(
  legacyRows,
  Arr.map((row) => row.id),
);

const sizeOf = (options: string | undefined) => {
  const found = /(?:^|,)size=(\d+)(?:,|$)/u.exec(options ?? "")?.[1];
  return found === undefined ? [] : [Number(found)];
};

/** The sizes a container was created with for `/tmp`, `/var/tmp` and `/dev/shm`, which a live resize never changes. */
export const createdTmpBytes = (host: {
  readonly tmpfs: Readonly<Record<string, string>>;
  readonly shmSize: number;
}): ReadonlyArray<number> =>
  Arr.dedupe([
    ...sizeOf(host.tmpfs["/tmp"]),
    ...sizeOf(host.tmpfs["/var/tmp"]),
    ...(host.shmSize > 0 ? [host.shmSize] : []),
  ]);

/**
 * The sizes a memory limit of any multiple of 128 MiB up to 64 GiB gives: a guess for a unit
 * whose container cannot be asked, as an earlier alloco overwrote the memory it started with.
 */
const LIKELY_TMP_BYTES = Arr.map(Arr.range(1, 512), (step) => workloadTmpBytes(step * 128));

/**
 * Converts every reproducible legacy fingerprint, at boot: later edits are then told apart by
 * section, and a live resize made by an earlier alloco no longer asks for a restart. `created`
 * holds, per unit, the sizes its container was created with; a unit without an entry is matched
 * against the likely ones instead.
 */
export const convertLegacy = Effect.fn("UnitConfig.convertLegacy")(function* (
  created: ReadonlyMap<Ids.UnitId, ReadonlyArray<number>>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (const row of yield* legacyRows) {
    const stored = yield* parse(row.applied_config);
    const next = yield* upgraded(row.id, stored, created.get(row.id) ?? LIKELY_TMP_BYTES);
    const applied = yield* serialize(next);
    if (applied === row.applied_config) continue;
    yield* sql`UPDATE unit SET applied_config = ${applied} WHERE id = ${row.id}`;
  }
});

/** Updates `applied_config` and `applied_limits_json` after Docker applies live limit changes. */
export const recordAppliedLimits = Effect.fn("UnitConfig.recordAppliedLimits")(function* (
  unitId: Ids.UnitId,
) {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* sql`
    SELECT limits_json, applied_config FROM unit WHERE id = ${unitId}
  `.pipe(Rows.oneOption(Schema.Struct({ ...LimitsRow.fields, ...AppliedRow.fields })));
  if (Option.isNone(row) || row.value.applied_config === null) return;
  // Convert first: a legacy hash is reproduced from the memory limit this replaces.
  const recorded = yield* parse(row.value.applied_config);
  const stored = yield* upgraded(unitId, recorded);
  const limits = limitsPart(row.value.limits_json);
  const applied = yield* serialize(
    stored._tag === "current"
      ? asCurrent({ ...stored.fingerprint, limits })
      : { ...stored, legacy: { ...stored.legacy, limits } },
  );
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
  const sql = yield* SqlClient.SqlClient;
  const applied = yield* appliedOf(unitId);
  if (Option.isNone(applied)) return;
  const stored = yield* parse(applied.value);
  const place = `${placeKey(volume, relPath)}:`;
  const written = stored._tag === "current" ? stored.fingerprint.written : stored.legacy.written;
  const kept = Arr.filter(written, (entry) => !entry.startsWith(place));
  if (kept.length === written.length) return;
  const next = yield* serialize(
    stored._tag === "current"
      ? asCurrent({ ...stored.fingerprint, written: kept })
      : { ...stored, legacy: { ...stored.legacy, written: kept } },
  );
  yield* sql`UPDATE unit SET applied_config = ${next} WHERE id = ${unitId}`;
});

const BehindRow = Schema.Struct({
  limits_json: Schema.fromJsonString(Catalog.UnitLimits),
  applied_config: Schema.String,
});

export const limitsBehind = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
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
              (stored) =>
                (stored._tag === "current" ? stored.fingerprint : stored.legacy).limits !==
                limitsPart(row.limits_json),
            ),
        }),
      ),
    ),
  );

/** Whether an operation still has the unit's saved limits to apply, so none has failed yet. */
export const applyingLimits = (unitId: Ids.UnitId) =>
  SqlClient.SqlClient.use((sql) =>
    Effect.map(
      sql`
        SELECT 1 FROM operation o JOIN operation_step s ON s.operation_id = o.id
        WHERE o.scope = 'unit:' || ${unitId} AND o.state = 'running'
          AND s.tag = ${LIMITS_STEP} AND s.state IN ('waiting', 'running')
      `.values,
      (rows) => rows.length > 0,
    ),
  );
