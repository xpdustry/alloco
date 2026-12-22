/** Shared `/v1` endpoint definitions: error unions, response helpers, and query parsers. */
import * as Arr from "effect/Array";
import { HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Str from "effect/String";

import { OperationAccepted } from "../Backups.ts";
import { MAX_OUTPUT_LIMIT } from "../Console.ts";
import {
  Busy,
  Conflict,
  EngineOffline,
  Forbidden,
  NotFound,
  Unauthenticated,
  Unavailable,
  ValidationProblem,
} from "../Errors.ts";
import { MAX_ACCESS_LOG_LIMIT } from "../Gateway.ts";
import * as Ids from "../Ids.ts";
import { MAX_PAGE_LIMIT } from "../Runtime.ts";
import { MAX_SYSTEM_LOG_LIMIT, SystemLogLevel } from "../System.ts";

export const Refusals = [
  Unauthenticated,
  Forbidden,
  NotFound,
  Conflict,
  Busy,
  ValidationProblem,
] as const;

/** Error union for endpoints that require a running, non-rootless container engine. */
export const EngineRefusals = [...Refusals, EngineOffline] as const;

/** Error union for endpoints that depend on the gateway or an external backup destination. */
export const UpstreamRefusals = [...Refusals, Unavailable] as const;

export const created = <S extends Schema.Top>(schema: S) => schema.pipe(HttpApiSchema.status(201));
export const removed = HttpApiSchema.NoContent;
export const acceptedWith = <S extends Schema.Top>(schema: S) =>
  schema.pipe(HttpApiSchema.status(202));
/** Accepted asynchronous operation. */
export const accepted = acceptedWith(OperationAccepted);

export const OrgParams = { orgId: Ids.OrgId };
export const ProjectParams = { projectId: Ids.ProjectId };
export const UnitParams = { unitId: Ids.UnitId };
export const VolumeParams = { volumeId: Ids.VolumeId };
export const OperationParams = { operationId: Ids.OperationId };

const Seq = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const limitUpTo = (maximum: number) =>
  Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum }));

const Flag = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (text) => text === "true",
      encode: (flag) => (flag ? "true" : "false"),
    }),
  ),
);

const isLogLevel = Schema.is(SystemLogLevel);

const levelsIn = (text: string): Arr.NonEmptyReadonlyArray<SystemLogLevel> => {
  const levels = Arr.filter(Str.split(text, ","), isLogLevel);
  return Arr.isReadonlyArrayNonEmpty(levels) ? levels : SystemLogLevel.literals;
};

const LogLevels = Schema.String.check(
  Schema.isPattern(/^(?:DEBUG|INFO|WARN|ERROR)(?:,(?:DEBUG|INFO|WARN|ERROR))*$/u),
).pipe(
  Schema.decodeTo(
    Schema.NonEmptyArray(SystemLogLevel),
    SchemaTransformation.transform({
      decode: levelsIn,
      encode: (levels: Arr.NonEmptyReadonlyArray<SystemLogLevel>) => Arr.join(levels, ","),
    }),
  ),
);

/** Query parameter decoders from string values. */
export const Query = {
  flag: Flag,
  seq: Seq,
  outputLimit: limitUpTo(MAX_OUTPUT_LIMIT),
  pageLimit: limitUpTo(MAX_PAGE_LIMIT),
  logLimit: limitUpTo(MAX_SYSTEM_LOG_LIMIT),
  accessLogLimit: limitUpTo(MAX_ACCESS_LOG_LIMIT),
  logLevels: LogLevels,
};
