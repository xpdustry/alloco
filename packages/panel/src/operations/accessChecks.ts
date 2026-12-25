import { type Access, MissingRights } from "@alloco/contract";
import * as Layer from "effect/Layer";
import { AsyncResult } from "effect/reactivity";
import type { Query } from "effect/ui";

import { CheckAccess, decisionsOf, ListMemberships } from "../api/sharedQueries.ts";

export const accessLayer = Layer.merge(CheckAccess.layerLive, ListMemberships.layerLive);

export const checking = (checks: ReadonlyArray<Access.Check>) =>
  checks.length === 0 ? undefined : { checks };

export interface Gate {
  readonly allowed: boolean;
  readonly reason: string | null;
}

/** Folds the decisions of one request into a gate per check, in request order. */
export const gatesOf = (read: Query.Result<typeof CheckAccess>): ((index: number) => Gate) => {
  const decisions = decisionsOf(read);
  return (index) => {
    const decision = decisions?.[index];
    if (decision === undefined)
      return {
        allowed: false,
        reason: AsyncResult.isFailure(read)
          ? "Could not verify permissions."
          : "Checking permissions…",
      };
    if (decision.status === "allow") return { allowed: true, reason: null };
    return {
      allowed: false,
      reason: MissingRights.sentence(decision.missing) || (decision.reason ?? "Permission denied."),
    };
  };
};
