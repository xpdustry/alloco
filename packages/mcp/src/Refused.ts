/** What a tool answers when it cannot do what it was asked, with what to do next. */
import { Access, ClientProblems, MissingRights, Refusals } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

export const Refused = Schema.Struct({
  status: Schema.Int,
  title: Schema.String,
  hint: Schema.String,
  outcome: Schema.optionalKey(Schema.Literal("unknown")).annotate({
    description: "Set when the answer was lost, so the change may have been made.",
  }),
  missing: Schema.optionalKey(Schema.Array(Access.MissingRight)),
  extendUrl: Schema.optionalKey(Schema.String),
  problem: Schema.Record(Schema.String, Schema.Unknown),
});
export type Refused = typeof Refused.Type;

/** The node as the MCP client reached it. It leaves a link relative until it knows its address. */
export const NodeOrigin = Context.Reference<Effect.Effect<string>>("alloco/mcp/NodeOrigin", {
  defaultValue: () => Effect.succeed(""),
});

/** Who the tools call as: a token, or a person's session (`--unsafe-person-session`). */
export const Caller = Context.Reference<MissingRights.Caller>("alloco/mcp/Caller", {
  defaultValue: () => "token",
});

const HINTS_BY_STATUS: Readonly<Record<number, string>> = {
  401: "Credential missing, expired, or revoked: configure a valid token.",
  404: "Not found or not visible: check the IDs with alloco_overview.",
  409: "Read the current state before you retry.",
  503: "A required node service is unavailable: retry shortly.",
};

const HINTS_BY_CODE: Readonly<Record<string, string>> = {
  stale_revision:
    "This changed since you read it. Read it again and review your change before retrying.",
  recipe_not_allowed:
    "This organisation disallows that recipe. Call alloco_recipes_list with its ID to choose another.",
};

/** The node's reason for refusing a custom workload in an organisation that only runs recipes. */
const RECIPES_ONLY = "This organisation only runs recipes.";

const hintOf = (status: number, { code, detail }: Readonly<Record<string, unknown>>) =>
  (Predicate.isString(code) ? HINTS_BY_CODE[code] : undefined) ??
  (detail === RECIPES_ONLY
    ? "Choose a recipe with alloco_recipes_list and pass its `latestRevision.id` as `recipeRevisionId`."
    : undefined) ??
  HINTS_BY_STATUS[status] ??
  "See `problem`.";

const refusal = (
  status: number,
  title: string,
  problem: Readonly<Record<string, unknown>> = {},
): Refused => ({ status, title, hint: hintOf(status, problem), problem });

/** A refusal of the tool's own, before or after the node answered. */
export const refused = (status: number, title: string, hint = "Check the arguments.") => {
  const answer: Refused = { status, title, hint, problem: {} };
  return Effect.fail(answer);
};

const withMissing = Effect.fnUntraced(function* (answer: Refused) {
  const missing = answer.status === 403 ? ClientProblems.missingOf(answer.problem) : [];
  if (missing.length === 0) return answer;
  const { extendUrl: link, ...problem } = Struct.omit(answer.problem, ["missing"]);
  const origin = yield* yield* NodeOrigin;
  const caller = yield* Caller;
  const extendUrl = Predicate.isString(link)
    ? ClientProblems.absoluteLink(link, origin)
    : undefined;
  const next =
    extendUrl === undefined
      ? MissingRights.advice(missing, caller)
      : "Send the token's owner `extendUrl` to review the request. Retry only after they approve it.";
  const named: Refused = {
    ...answer,
    hint: `${MissingRights.sentence(missing)} ${next}`,
    missing,
    ...(extendUrl === undefined ? {} : { extendUrl }),
    problem,
  };
  return named;
});

/** An unreadable answer is quoted in its error, at any length. */
const DETAIL_CHARS = 500;

export const refusalOf = Effect.fn("Mcp.refusalOf")(function* (error: unknown) {
  const read = yield* Refusals.read(error);
  switch (read._tag) {
    case "problem":
      return yield* withMissing(refusal(read.status, read.title, read.problem));
    case "status":
      return refusal(read.status, `HTTP ${read.status}`);
    case "unanswered": {
      const lost: Refused = {
        status: 504,
        title: "The node did not answer, so the change may have been made.",
        hint: "Read the current state before you send it again.",
        outcome: "unknown",
        problem: { detail: read.message.slice(0, DETAIL_CHARS) },
      };
      return lost;
    }
    case "unreachable":
    case "unreadable":
      return refusal(502, "Could not reach the node or read its answer.", {
        detail: read.message.slice(0, DETAIL_CHARS),
      });
  }
});
