import * as Cause from "effect/Cause";
import { HttpClientError } from "effect/http";
import { HttpApiClientError } from "effect/http-api";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { wordsOf } from "./problemWords.ts";

export const Problem = Schema.Struct({
  title: Schema.String,
  detail: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.Finite),
  points: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What the whole node has, not only what was asked: a banner names it, not the screen. */
  wholeNode: Schema.optionalKey(Schema.Boolean),
  /** The node said what the person lacks, so asking again does not help. */
  denied: Schema.optionalKey(Schema.Boolean),
  /** Nothing of the node answered, which the shell says once for the whole page. */
  unreachable: Schema.optionalKey(Schema.Boolean),
  /** The change was sent, and may have been made. */
  unconfirmed: Schema.optionalKey(Schema.Boolean),
});
export type Problem = typeof Problem.Type;

const decodeProblem = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.String,
    status: Schema.Finite,
    detail: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
  }),
);

const isProblem = Schema.is(Problem);
const isApiClientError = Schema.is(HttpApiClientError.HttpApiClientError);

const unread = (title: string, status: number | null = null): Problem => ({
  title,
  detail: null,
  requestId: null,
  status,
});

/** Not a status of HTTP: `lostAnswers.ts` gives it to a change whose answer never came. */
export const LOST_ANSWER = 599;

export const UNCONFIRMED: Problem = {
  title: "Alloco did not answer",
  detail: "The change may have been made. Check before you try again.",
  requestId: null,
  status: null,
  unconfirmed: true,
};

const answerOf = (error: unknown) => {
  if (HttpClientError.isHttpClientError(error)) return error.response?.status ?? null;
  if (!isApiClientError(error)) return undefined;
  return error.kind === "TransportError" ? null : error.status;
};

/** What a proxy answers when the node does not. Cloudflare has its own statuses for it. */
export const isUnreachable = (status: number) =>
  (status >= 502 && status <= 504) || (status >= 520 && status <= 530);

export const problemOf = (error: unknown): Problem => {
  if (isProblem(error)) return error;
  if (Cause.isCause(error)) return problemOf(Cause.squash(error));
  const answered = decodeProblem(error);
  if (Option.isSome(answered)) {
    const { title, status, detail = null, requestId = null } = answered.value;
    const said = { title, status, detail, requestId, ...wordsOf(error) };
    return said.detail === said.title ? { ...said, detail: null } : said;
  }
  const status = answerOf(error);
  if (status === undefined) return unread("The node sent an unexpected reply.");
  if (status === LOST_ANSWER) return UNCONFIRMED;
  if (status === null) return { ...unread("Unable to reach the node."), unreachable: true };
  return isUnreachable(status)
    ? {
        ...unread("The node is temporarily unreachable. Try again in a moment.", status),
        unreachable: true,
      }
    : unread(`Request failed (${status}).`, status);
};

/** What a problem adds to its title: the panel's own points, or else what the node said. */
export const explanationOf = ({ detail, points = [] }: Problem) =>
  points.length === 0 ? detail : points.join(" ");

const ended = (text: string) => (/[.!?]$/u.test(text) ? text : `${text}.`);

export const sentenceOf = (problem: Problem) => {
  const explanation = explanationOf(problem);
  return explanation === null ? problem.title : `${ended(problem.title)} ${explanation}`;
};

const READS = /^Could not (?:load|refresh|read) (.+)$/u;
const CHANGES = /^Could not (.+)$/u;

/**
 * A problem under the name of what failed, as "Could not load the volumes". What the whole node has
 * keeps its own name, and a refusal says what the person cannot do, since no retry helps.
 */
export const problemUnder = (title: string, problem: Problem): Problem => {
  if (problem.wholeNode === true) return problem;
  if (problem.denied !== true)
    return { ...problem, title, detail: sentenceOf(problem), points: [] };
  return {
    ...problem,
    title: title.replace(READS, "You cannot see $1").replace(CHANGES, "You cannot $1"),
    detail: explanationOf(problem) ?? problem.title,
    points: [],
  };
};

export const CodedProblem = Schema.Struct({
  ...Problem.fields,
  code: Schema.NullOr(Schema.String),
});
export type CodedProblem = typeof CodedProblem.Type;

const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

export const codedProblemOf = (error: unknown): CodedProblem => ({
  ...problemOf(error),
  code: Option.match(decodeCode(error), { onNone: () => null, onSome: ({ code }) => code }),
});

export const isStale = ({ code }: { readonly code?: string | null }) => code === "stale_revision";
