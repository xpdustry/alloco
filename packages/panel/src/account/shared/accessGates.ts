import { Access, MissingRights } from "@alloco/contract";
import * as Equal from "effect/Equal";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { Query } from "effect/ui";

import { retainedQueryValue } from "../../api/retainedQueryValue.ts";
import { type CheckAccess } from "../../api/sharedQueries.ts";

export const Gate = Schema.Struct({
  state: Schema.Literals(["allowed", "denied", "checking", "failed"]),
  allowed: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  missing: Schema.Array(Access.MissingRight),
});
export type Gate = typeof Gate.Type;

export const ALLOWED: Gate = { state: "allowed", allowed: true, reason: null, missing: [] };

export const CHECKING: Gate = {
  state: "checking",
  allowed: false,
  reason: "Checking permissions…",
  missing: [],
};

export const FAILED: Gate = {
  state: "failed",
  allowed: false,
  reason: "Could not verify permissions.",
  missing: [],
};

export const deniedBecause = (reason: string): Gate => ({
  state: "denied",
  allowed: false,
  reason,
  missing: [],
});

const reasonOf = ({ missing, reason }: Access.CapabilityDecision) => {
  const sentence = MissingRights.sentence(missing);
  return Str.isNonEmpty(sentence) ? sentence : (reason ?? "Permission denied.");
};

export type AccessAnswers = Query.Result<typeof CheckAccess>;

export const gateOf = (answers: AccessAnswers, check: Access.Check): Gate => {
  const answered = retainedQueryValue(answers)?.answers.find((each) =>
    Equal.equals(each.check, check),
  );
  if (answered === undefined) return AsyncResult.isFailure(answers) ? FAILED : CHECKING;
  const { decision } = answered;
  return decision.status === "allow"
    ? ALLOWED
    : { ...deniedBecause(reasonOf(decision)), missing: decision.missing };
};

export const bothOf = (first: Gate, second: Gate): Gate => (first.allowed ? second : first);
