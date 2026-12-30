import * as Arr from "effect/Array";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Str from "effect/String";

import { OperationAccepted } from "../Backups.ts";
import { MAX_OUTPUT_LIMIT } from "../Console.ts";
import { MAX_ACCESS_LOG_LIMIT } from "../Gateway.ts";
import * as Ids from "../Ids.ts";
import { MAX_PAGE_LIMIT } from "../Runtime.ts";
import { MAX_SYSTEM_LOG_LIMIT, SystemLogLevel } from "../System.ts";

export const { get, post, put, patch, delete: del } = HttpApiEndpoint;

export const created = <S extends Schema.Top>(schema: S) => schema.pipe(HttpApiSchema.status(201));
export const removed = HttpApiSchema.NoContent;
export const acceptedWith = <S extends Schema.Top>(schema: S) =>
  schema.pipe(HttpApiSchema.status(202));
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

const MAX_LISTED = 100;

/** Several IDs in one query parameter, separated by commas. */
export const idList = <A extends string>(id: Schema.Codec<A, string>) =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.NonEmptyArray(id).check(Schema.isMaxLength(MAX_LISTED)),
      SchemaTransformation.transform({
        decode: (text): Arr.NonEmptyReadonlyArray<string> => Str.split(text, ","),
        encode: (ids: Arr.NonEmptyReadonlyArray<string>) => Arr.join(ids, ","),
      }),
    ),
  ).annotate({
    description: `Up to ${MAX_LISTED}, separated by commas. The answer leaves out those the caller cannot read.`,
  });

export const Query = {
  flag: Flag,
  seq: Seq,
  outputLimit: limitUpTo(MAX_OUTPUT_LIMIT),
  pageLimit: limitUpTo(MAX_PAGE_LIMIT),
  logLimit: limitUpTo(MAX_SYSTEM_LOG_LIMIT),
  accessLogLimit: limitUpTo(MAX_ACCESS_LOG_LIMIT),
  logLevels: LogLevels,
};
