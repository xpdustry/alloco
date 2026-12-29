/**
 * Stored `effective_specs.spec_json` schema and deterministic hardened container builder
 * (limits, static bridge address, mounts, ports, environment, and cgroup path resolution).
 */
import { Catalog, Ids } from "@alloco/contract";
import {
  type ContainerCreateSpec,
  type EnvValue,
  type Mount,
  type PortBinding,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { unitContainerName } from "@alloco/runtime/engine/UnitContainer.ts";
import {
  Preparation,
  type OtherMount,
  type PreparedMount,
} from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";

import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import * as RecipeCompile from "#recipes/StepCompiler.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { readUnit, type UnitRow } from "./reconciler/ReconcileRows.ts";

const MiB = 1024 * 1024;
export const DEFAULT_STOP_GRACE_SECONDS = 10;
const PUBLISH_IPV4 = ["0.0.0.0"];
const PUBLISH_DUAL = ["0.0.0.0", "::"];

const SpecRow = Schema.Struct({
  specId: Ids.SpecId,
  specHash: Schema.String,
  imageDigest: Schema.String,
  spec: Schema.fromJsonString(UnitSpec),
});

const UnitMount = Schema.Struct({
  volumeId: Ids.VolumeId,
  target: Schema.String,
  readOnly: Schema.BooleanFromBit,
  preparation: Schema.fromJsonString(Preparation),
  shareGroupGid: Schema.NullOr(Schema.Int),
});
export type UnitMount = typeof UnitMount.Type;

export interface SpecInputs {
  readonly unit: UnitRow;
  readonly specId: Ids.SpecId;
  readonly specHash: string;
  readonly imageDigest: string;
  readonly spec: UnitSpec;
  readonly mounts: ReadonlyArray<UnitMount>;
  readonly ports: ReadonlyArray<Builtins.PortRow>;
  /** Effective unit variables (unit overrides project). */
  readonly variables: ReadonlyArray<Environment.Entry>;
  /** Same snapshot split by scope for template rendering. */
  readonly environment: Environment.Environment;
}

const notStartable = (reason: string) =>
  Conflict.make({ code: "unit_not_startable", detail: reason });

export const readInputs = Effect.fn("ContainerSpec.readInputs")(function* (
  unitId: Ids.UnitId,
  which: "desired" | "applied",
) {
  const sql = yield* ReadSql;
  const unit = yield* Effect.map(readUnit(unitId), Option.getOrNull);
  if (unit === null) return yield* notStartable("The server no longer exists.");
  const specId = which === "desired" ? unit.desiredSpecId : unit.appliedSpecId;
  if (specId === null) {
    return yield* notStartable(`The server has no ${which} spec to run yet.`);
  }
  const spec = yield* sql`
    SELECT id AS "specId", hash AS "specHash", image_digest AS "imageDigest", spec_json AS spec
    FROM effective_spec WHERE id = ${specId}
  `.pipe(Rows.oneOr(SpecRow, () => notStartable(`Spec ${specId} is missing.`)));
  const mounts = yield* sql`
    SELECT m.volume_id AS "volumeId", m.target, m.read_only AS "readOnly",
      v.share_group_gid AS "shareGroupGid", a.preparation_json AS preparation
    FROM mount m
    JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    WHERE m.unit_id = ${unitId} ORDER BY m.target
  `.pipe(Rows.all(UnitMount));
  const ports = yield* Builtins.unitPorts(unitId);
  const environment = yield* Environment.read(unitId);
  const variables = Environment.effective(environment);
  const inputs: SpecInputs = { ...spec, unit, mounts, ports, variables, environment };
  return inputs;
});

/** Wraps a variable for container build: secrets enter the spec hash by version only, never value. */
const envValueOf = (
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

export const sortedMounts = <M extends Mount | PreparedMount>(mounts: ReadonlyArray<M>) =>
  Arr.sort(mounts, (a: M, b: M) => Str.Order(a.target, b.target));

const portsOf = (inputs: SpecInputs, ipv6: boolean) =>
  Arr.flatMap(
    inputs.ports,
    ({
      host_port: hostPort,
      container_port: containerPort,
      protocol,
    }): ReadonlyArray<PortBinding> =>
      hostPort === null
        ? []
        : Arr.map(ipv6 ? PUBLISH_DUAL : PUBLISH_IPV4, (hostIp) => ({
            containerPort,
            protocol,
            hostIp,
            hostPort,
          })),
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

/** The container of these inputs, the same each time; secrets count by version only. */
export const build = (
  inputs: SpecInputs,
  context: {
    readonly installation: string;
    readonly managed: ReadonlyArray<OtherMount>;
    readonly env: Readonly<Record<string, EnvValue>>;
    readonly ipv6?: boolean | undefined;
  },
): ContainerCreateSpec<"server"> => {
  const { spec, unit } = inputs;
  const { installation, managed, env, ipv6 = false } = context;
  const { entrypoint, cmd } = spec;
  const groups = groupsOf(inputs);
  // IPv6 inside: the project network has it and the server does not turn it off.
  const listensIpv6 = ipv6 && spec.ipv4Only !== true;
  return {
    ...Struct.pick(spec, ["user", "capAdd", "workingDir", "stopSignal", "tmpfs", "shmSizeBytes"]),
    name: unitContainerName(installation, unit.unitId, {
      organisation: unit.organisationName,
      project: unit.projectName,
      unit: unit.name,
    }),
    kind: "server",
    labels: {
      [Label.organisation]: unit.organisationId,
      [Label.project]: unit.projectId,
      [Label.unit]: unit.unitId,
      [Label.organisationName]: unit.organisationName,
      [Label.projectName]: unit.projectName,
      [Label.unitName]: unit.name,
    },
    image: inputs.imageDigest,
    ...(groups.length === 0 ? {} : { groupAdd: groups }),
    ...(entrypoint === undefined
      ? {}
      : { entrypoint: RecipeCompile.withBindAddress(entrypoint, listensIpv6) }),
    ...(cmd === undefined ? {} : { cmd: RecipeCompile.withBindAddress(cmd, listensIpv6) }),
    env: { ...env, ...spec.env },
    resources: liveLimits(unit.limits),
    // Only a network with IPv6 has any to turn off: on one without, as on a kernel booted without
    // IPv6, the sysctl does not exist and the container would not start.
    ...(ipv6 && !listensIpv6 ? { ipv4Only: true } : {}),
    // Sorted, so that a parent path is mounted before what is below it.
    mounts: sortedMounts<Mount>([
      ...Arr.map(inputs.mounts, ({ volumeId, target, readOnly, preparation }) => ({
        type: "volume" as const,
        name: preparation.engineVolume ?? objectName(installation, volumeId),
        target,
        readOnly,
      })),
      ...managed,
    ]),
    network: {
      mode: "bridge",
      network: networkName(installation, unit.projectId),
      ipv4Address: unit.bridgeIp,
      aliases: [unit.name],
    },
    ports: portsOf(inputs, ipv6),
    console: spec.console === true,
  };
};
