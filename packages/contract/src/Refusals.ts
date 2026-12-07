/** Client-side error decoder for `/v1` calls, shared by the CLI and MCP server. */
import * as Effect from "effect/Effect";
import { HttpClientError } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** Decodes an RFC 9457 problem body or error while preserving all extension fields. */
const decodeProblem = Schema.decodeUnknownOption(
  Schema.StructWithRest(Schema.Struct({ status: Schema.Int, title: Schema.String }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
);

export type Refusal =
  /** RFC 9457 problem returned by the node (declared or undeclared status). */
  | {
      readonly _tag: "problem";
      readonly status: number;
      readonly title: string;
      readonly problem: Readonly<Record<string, unknown>>;
    }
  /** Undeclared HTTP status without an RFC 9457 problem body. */
  | { readonly _tag: "status"; readonly status: number; readonly methodAndUrl: string }
  | { readonly _tag: "unreachable"; readonly message: string }
  /** Response body that the client could not decode. */
  | { readonly _tag: "unreadable"; readonly message: string };

/** Decodes a `/v1` call failure into a structured `Refusal`. */
export const read = Effect.fn("Refusals.read")(function* (error: unknown) {
  const problem = decodeProblem(error);
  if (Option.isSome(problem)) {
    const { status, title } = problem.value;
    const declared: Refusal = { _tag: "problem", status, title, problem: problem.value };
    return declared;
  }
  if (HttpClientError.isHttpClientError(error)) {
    const response = error.response;
    if (response === undefined) {
      const unreachable: Refusal = { _tag: "unreachable", message: error.message };
      return unreachable;
    }
    const status = response.status;
    if (status < 400 && error.reason._tag !== "StatusCodeError") {
      const unreadable: Refusal = { _tag: "unreadable", message: error.message };
      return unreadable;
    }
    const body = yield* Effect.option(response.json);
    const carried = Option.flatMap(body, decodeProblem);
    const undeclared: Refusal = Option.match(carried, {
      onNone: () => ({
        _tag: "status",
        status,
        methodAndUrl: error.reason.methodAndUrl,
      }),
      onSome: (found) => ({
        _tag: "problem",
        status,
        title: found.title,
        problem: { ...found, status },
      }),
    });
    return undeclared;
  }
  const message = Predicate.hasProperty(error, "message") ? String(error.message) : String(error);
  const unreadable: Refusal = { _tag: "unreadable", message };
  return unreadable;
});
