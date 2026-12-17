/**
 * Stored `effective_specs.spec_json` schema and deterministic hardened Docker container builder
 * (limits, static bridge address, mounts, ports, environment, and cgroup path resolution).
 */
import { Catalog, FileMode, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as Environment from "#catalog/Environment.ts";
import { Label, objectName } from "#engine/Labels.ts";
import {
  type ContainerCreateSpec,
  type EnvValue,
  type Mount,
  type PortBinding,
} from "#engine/Objects.ts";
import { unitContainerName } from "#engine/UnitContainer.ts";
import * as RecipeCompile from "#recipe-core/Steps.ts";
import { isPrepared } from "#storage/VolumeProvisioner.ts";
import { Conflict } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";

import { readUnit, type UnitRow } from "./reconciler/ReconcileRows.ts";

const MiB = 1024 * 1024;
export const DEFAULT_STOP_GRACE_SECONDS = 10;
const PUBLISH_IPV4 = "0.0.0.0";
const PUBLISH_IPV6 = "::";

const Id = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const TmpfsMode = Schema.Int.pipe(Schema.refine(FileMode.isTmpfsMode));

export const UnitSpec = Schema.Struct({
  /** Original image reference resolved to `image_digest`. */
  image: Schema.String,
  user: Schema.Struct({ uid: Runtime.ContainerUid, gid: Runtime.ContainerGid }),
  /** True when `user` was resolved from the image rather than explicitly configured. */
  userFromImage: Schema.optionalKey(Schema.Literal(true)),
  groupAdd: Id.pipe(Schema.Array, Schema.optionalKey),
  capAdd: Catalog.UnitCapability.pipe(Schema.Array, Schema.optionalKey),
  entrypoint: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  cmd: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  workingDir: Schema.optionalKey(Schema.String),
  /** Fixed process environment overrides (e.g. a recipe's `JAVA_HOME`), applied over unit variables. */
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  tmpfs: Schema.Struct({
    path: Schema.String,
    sizeBytes: Id,
    mode: Schema.optionalKey(TmpfsMode),
  }).pipe(Schema.Array, Schema.optionalKey),
  shmSizeBytes: Schema.optionalKey(Id),
  console: Schema.optionalKey(Schema.Boolean),
  stopGraceSeconds: Schema.optionalKey(Id),
  /** A recipe's stop signal; the image's own without one. */
  stopSignal: Schema.optionalKey(Schema.String),
  /** IPv6 off inside the container, for a server that listens on IPv4 only. Only ever `true`. */
  ipv4Only: Schema.optionalKey(Schema.Literal(true)),
  readiness: Schema.optionalKey(Catalog.UnitReadiness),
});
export type UnitSpec = typeof UnitSpec.Type;

const SpecRow = Schema.Struct({
  id: Ids.SpecId,
  hash: Schema.String,
  image_digest: Schema.String,
  spec_json: Schema.fromJsonString(UnitSpec),
});

const Preparation = Schema.fromJsonString(
  Schema.Struct({
    engineVolume: Schema.optionalKey(Schema.String),
    handOver: Schema.optionalKey(Schema.Boolean),
    permissions: Schema.optionalKey(Schema.Literals(["done", "skipped"])),
  }),
);
const MountRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
  share_group_gid: Schema.NullOr(Schema.Int),
  preparation_json: Preparation,
});

const PortRow = Schema.Struct({
  container_port: Schema.Int,
  protocol: Catalog.Protocol,
  host_port: Schema.NullOr(Schema.Int),
});

export interface UnitMount {
  readonly volumeId: Ids.VolumeId;
  readonly target: string;
  readonly readOnly: boolean;
  readonly engineVolume: string | null;
  readonly shareGroupGid: number | null;
  readonly prepared: boolean;
}

export interface SpecInputs {
  readonly unit: UnitRow;
  readonly specId: Ids.SpecId;
  readonly specHash: string;
  readonly imageDigest: string;
  readonly spec: UnitSpec;
  readonly mounts: ReadonlyArray<UnitMount>;
  readonly ports: ReadonlyArray<typeof PortRow.Type>;
  /** Effective unit variables (unit overrides project). */
  readonly variables: ReadonlyArray<Environment.Entry>;
  /** Same snapshot split by scope for template rendering. */
  readonly environment: Environment.Environment;
}

const notStartable = (reason: string) =>
  Conflict.make({ code: "unit_not_startable", detail: reason });

const readSpec = (specId: Ids.SpecId) =>
  SqlClient.SqlClient.use((sql) =>
    sql`SELECT id, hash, image_digest, spec_json FROM effective_spec WHERE id = ${specId}`.pipe(
      Rows.oneOption(SpecRow),
    ),
  );

export const readInputs = Effect.fn("ContainerSpec.readInputs")(function* (
  unitId: Ids.UnitId,
  which: "desired" | "applied",
) {
  const sql = yield* SqlClient.SqlClient;
  const unit = yield* readUnit(unitId);
  if (Option.isNone(unit)) return yield* notStartable("The server no longer exists.");
  const specId =
    which === "desired" ? unit.value.facts.desiredSpecId : unit.value.facts.appliedSpecId;
  if (specId === null) {
    return yield* notStartable(`The server has no ${which} spec to run yet.`);
  }
  const spec = yield* readSpec(specId);
  if (Option.isNone(spec)) return yield* notStartable(`Spec ${specId} is missing.`);
  const mounts = yield* sql`
    SELECT m.volume_id, m.target, m.read_only, v.share_group_gid, a.preparation_json
    FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    WHERE m.unit_id = ${unitId} ORDER BY m.target
  `.pipe(Rows.all(MountRow));
  const ports = yield* sql`
    SELECT p.container_port, p.protocol, c.host_port
    FROM unit_port p LEFT JOIN port_claim c ON c.port_id = p.id
    WHERE p.unit_id = ${unitId} ORDER BY p.container_port, p.protocol
  `.pipe(Rows.all(PortRow));
  const environment = yield* Environment.read(unitId);
  const inputs: SpecInputs = {
    unit: unit.value,
    specId: spec.value.id,
    specHash: spec.value.hash,
    imageDigest: spec.value.image_digest,
    spec: spec.value.spec_json,
    mounts: Arr.map(mounts, (row) => ({
      volumeId: row.volume_id,
      target: row.target,
      readOnly: row.read_only === 1,
      engineVolume: row.preparation_json.engineVolume ?? null,
      shareGroupGid: row.share_group_gid,
      prepared: isPrepared(row.preparation_json),
    })),
    ports,
    variables: Environment.effective(environment),
    environment,
  };
  return inputs;
});

/** Wraps a variable for container build: secrets enter the spec hash by version only, never value. */
export const envValueOf = (
  value: Environment.Value,
  secrets: ReadonlyMap<Ids.SecretVersionId, Redacted.Redacted<string>>,
): EnvValue | undefined => {
  if (value.kind === "value") return value.value;
  const secret = secrets.get(value.version);
  return secret === undefined ? undefined : { secret, version: value.version };
};

/**
 * Opens secret variables over which the recipe's `fixed` values run, and rejects the environment
 * the container gets when it exceeds `MAX_SERVER_ENV_CHARS`: a variable a fixed value hides counts
 * for nothing, and the fixed value in its place does.
 */
export const openEnv = (
  variables: ReadonlyArray<Environment.Entry>,
  secrets: ReadonlyMap<Ids.SecretVersionId, Redacted.Redacted<string>>,
  fixed: Readonly<Record<string, string>> = {},
  defaults: Readonly<Record<string, string>> = {},
): Result.Result<Record<string, EnvValue>, string> => {
  const env: Record<string, EnvValue> = {};
  let total = 0;
  for (const variable of variables) {
    if (Object.hasOwn(fixed, variable.key)) continue;
    const value = envValueOf(variable.value, secrets);
    if (value === undefined) continue;
    total += typeof value === "string" ? value.length : Redacted.value(value.secret).length;
    env[variable.key] = value;
  }
  for (const [key, value] of Object.entries(fixed)) {
    total += value.length;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (Object.hasOwn(env, key)) continue;
    total += value.length;
    env[key] = value;
  }
  return total > Environment.MAX_SERVER_ENV_CHARS
    ? Result.fail(
        `The variables and fixed values are more than ${Environment.MAX_SERVER_ENV_CHARS} characters together once their secrets are opened.`,
      )
    : Result.succeed(env);
};

export const requireEnv = (
  variables: ReadonlyArray<Environment.Entry>,
  secrets: ReadonlyMap<Ids.SecretVersionId, Redacted.Redacted<string>>,
  fixed: Readonly<Record<string, string>> = {},
  defaults: Readonly<Record<string, string>> = {},
) =>
  Effect.mapError(Effect.fromResult(openEnv(variables, secrets, fixed, defaults)), (reason) =>
    notStartable(`The variables do not fit: ${reason}`),
  );

export const networkName = (installation: string, projectId: Ids.ProjectId) =>
  objectName(installation, projectId);

export const stopGraceOf = (spec: UnitSpec) => spec.stopGraceSeconds ?? DEFAULT_STOP_GRACE_SECONDS;

const byTarget = (a: Mount, b: Mount) => Str.Order(a.target, b.target);

/** Sorts mounts by normalized target path so Docker mounts parent paths before nested children. */
const mountsOf = (
  installation: string,
  inputs: SpecInputs,
  managed: ReadonlyArray<Mount>,
): ReadonlyArray<Mount> =>
  Arr.sort(
    [
      ...Arr.map(inputs.mounts, (mount): Mount => ({
        type: "volume",
        name: mount.engineVolume ?? objectName(installation, mount.volumeId),
        target: mount.target,
        readOnly: mount.readOnly,
      })),
      ...managed,
    ],
    byTarget,
  );

const portsOf = (inputs: SpecInputs, ipv6: boolean): ReadonlyArray<PortBinding> =>
  Arr.flatMap(inputs.ports, (port) =>
    port.host_port === null
      ? []
      : [
          {
            containerPort: port.container_port,
            protocol: port.protocol,
            hostIp: PUBLISH_IPV4,
            hostPort: port.host_port,
          },
          ...(ipv6
            ? [
                {
                  containerPort: port.container_port,
                  protocol: port.protocol,
                  hostIp: PUBLISH_IPV6,
                  hostPort: port.host_port,
                },
              ]
            : []),
        ],
  );

const groupsOf = (inputs: SpecInputs) =>
  Arr.sort(
    Arr.dedupe([
      ...(inputs.spec.groupAdd ?? []),
      ...Arr.flatMap(inputs.mounts, (mount) => Arr.fromNullishOr(mount.shareGroupGid)),
    ]),
    Num.Order,
  );

export const liveLimits = (limits: Catalog.UnitLimits) => ({
  cpuMillis: limits.cpuMillis,
  memoryBytes: limits.memoryMiB * MiB,
  pidsLimit: limits.pidsLimit,
});

/** Builds a deterministic container create spec; secrets hash by version only. */
export const build = (
  inputs: SpecInputs,
  context: {
    readonly installation: string;
    readonly managed: ReadonlyArray<Mount>;
    readonly env: Readonly<Record<string, EnvValue>>;
    readonly ipv6?: boolean | undefined;
  },
): ContainerCreateSpec => {
  const { spec, unit } = inputs;
  const groups = groupsOf(inputs);
  const ipv4Only = spec.ipv4Only === true && context.ipv6 === true;
  // IPv6 inside: the project network has it and the server does not turn it off.
  const ipv6 = context.ipv6 === true && spec.ipv4Only !== true;
  return {
    name: unitContainerName(context.installation, unit.facts.unitId, {
      organisation: unit.organisationName,
      project: unit.projectName,
      unit: unit.name,
    }),
    kind: "server",
    labels: {
      [Label.organisation]: unit.facts.organisationId,
      [Label.project]: unit.facts.projectId,
      [Label.unit]: unit.facts.unitId,
      [Label.organisationName]: unit.organisationName,
      [Label.projectName]: unit.projectName,
      [Label.unitName]: unit.name,
    },
    image: inputs.imageDigest,
    user: spec.user,
    ...(groups.length === 0 ? {} : { groupAdd: groups }),
    ...(spec.capAdd === undefined ? {} : { capAdd: spec.capAdd }),
    ...(spec.entrypoint === undefined
      ? {}
      : { entrypoint: RecipeCompile.withBindAddress(spec.entrypoint, ipv6) }),
    ...(spec.cmd === undefined ? {} : { cmd: RecipeCompile.withBindAddress(spec.cmd, ipv6) }),
    ...(spec.workingDir === undefined ? {} : { workingDir: spec.workingDir }),
    ...(spec.stopSignal === undefined ? {} : { stopSignal: spec.stopSignal }),
    env: { ...context.env, ...spec.env },
    resources: liveLimits(unit.limits),
    ...(spec.tmpfs === undefined ? {} : { tmpfs: spec.tmpfs }),
    ...(spec.shmSizeBytes === undefined ? {} : { shmSizeBytes: spec.shmSizeBytes }),
    // Only a network with IPv6 has any to turn off: on one without, as on a kernel booted without
    // IPv6, the sysctl does not exist and the container would not start.
    ...(ipv4Only ? { ipv4Only: true } : {}),
    mounts: mountsOf(context.installation, inputs, context.managed),
    network: {
      mode: "bridge",
      network: networkName(context.installation, unit.facts.projectId),
      ipv4Address: unit.bridgeIp,
      aliases: [unit.name],
    },
    ports: portsOf(inputs, context.ipv6 === true),
    console: spec.console === true,
  };
};

/**
 * Where Docker puts a container's cgroup under its driver's default parent. The node runs in a PID
 * namespace of its own, so a container's host PID says nothing it could read in `/proc`.
 */
export const cgroupPathOf = (root: string, driver: string, containerId: string) =>
  driver === "systemd"
    ? `${root}/system.slice/docker-${containerId}.scope`
    : `${root}/docker/${containerId}`;
