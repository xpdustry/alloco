import type { Access } from "@alloco/contract";
import * as Schema from "effect/Schema";
import type { Query } from "effect/ui";

import { type CheckAccess, decisionsOf } from "../api/sharedQueries.ts";

const AccessGateSchema = Schema.Struct({
  allowed: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
});
export type AccessGate = typeof AccessGateSchema.Type;

const CHECKING: AccessGate = { allowed: false, reason: null };
const LEFT_TO_THE_NODE: AccessGate = { allowed: true, reason: null };

export const accessGate = (result: Query.Result<typeof CheckAccess>, index: number): AccessGate => {
  const decision = decisionsOf(result)?.[index];
  if (decision === undefined) return result._tag === "Failure" ? LEFT_TO_THE_NODE : CHECKING;
  return {
    allowed: decision.status === "allow",
    reason: decision.status === "allow" ? null : (decision.reason ?? "You cannot do this."),
  };
};

export const checksOf = (checks: ReadonlyArray<Access.Check>) => ({ checks });
