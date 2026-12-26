import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { explanationOf, Problem, problemOf } from "../ui/problem.ts";

export const FileProblem = Schema.Struct({
  ...Problem.fields,
  code: Schema.optionalKey(Schema.String),
  entries: Schema.optionalKey(Schema.Finite),
  unconfirmed: Schema.optionalKey(Schema.Boolean),
});
export type FileProblem = typeof FileProblem.Type;

const isFileProblem = Schema.is(FileProblem);

const decodeReason = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optionalKey(Schema.String),
    entries: Schema.optionalKey(Schema.Finite),
  }),
);

export const fileProblemOf = (error: unknown): FileProblem =>
  isFileProblem(error)
    ? error
    : { ...problemOf(error), ...Option.getOrElse(decodeReason(error), () => ({})) };

export const fileProblem = (
  title: string,
  detail: string | null = null,
  rest: Partial<FileProblem> = {},
): FileProblem => ({ title, detail, requestId: null, status: null, ...rest });

export const CANCELLED = "cancelled";

/** For a transfer that was cancelled, and never said how it ended. */
export const LOOK_FIRST = "The node did not answer in time. Look for it in the folder.";

export const explain = (problem: Problem) => explanationOf(problem) ?? problem.title;

/** A 409 without a code says that the node is busy, which every other path would meet too. */
export const isAboutOnePath = ({ status, code }: FileProblem) =>
  status === 409 ? code !== undefined : status !== null && [403, 404, 422].includes(status);

export const isBlockedByPermissions = ({ code, detail }: FileProblem) =>
  code === "files_command_failed" &&
  /Permission denied|Operation not permitted/u.test(detail ?? "");
