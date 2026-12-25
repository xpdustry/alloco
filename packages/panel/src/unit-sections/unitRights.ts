import { type Access, type Ids, MissingRights } from "@alloco/contract";
import type { Query } from "effect/ui";
import type { Html } from "effect/ui/html";

import type { Gate } from "../account/shared/accessGates.ts";
import { type CheckAccess, decisionsOf } from "../api/sharedQueries.ts";

export interface Right {
  readonly allowed: boolean;
  readonly missing: string | null;
}

/** For a kit control that explains what is missing. */
export const gateOfRight = ({ allowed, missing }: Right): Gate => ({
  state: allowed ? "allowed" : missing === null ? "checking" : "denied",
  allowed,
  reason: missing,
  missing: [],
});

type Decisions = Query.Result<typeof CheckAccess>;

export const onUnit = <const Action extends Access.Action>(
  unit: Ids.UnitId,
  actions: ReadonlyArray<Action>,
) => actions.map((action) => ({ action, targets: { unit } }));

export const onUnitScope = <const Action extends Access.Action>(
  unit: Ids.UnitId,
  actions: ReadonlyArray<Action>,
) => actions.map((action) => ({ action, targets: { scope: `unit:${unit}` as const } }));

export const onProject = <const Action extends Access.Action>(
  project: Ids.ProjectId,
  actions: ReadonlyArray<Action>,
) => actions.map((action) => ({ action, targets: { project } }));

const rightIn = (decision: Access.CapabilityDecision | undefined): Right => {
  if (decision === undefined) return { allowed: false, missing: null };
  if (decision.status === "allow") return { allowed: true, missing: null };
  const missing = MissingRights.sentence(decision.missing);
  return {
    allowed: false,
    missing: missing === "" ? (decision.reason ?? "You do not have permission.") : missing,
  };
};

export const rightsOf = <Action extends Access.Action>(
  result: Decisions,
  actions: ReadonlyArray<Action>,
) => {
  const decisions = decisionsOf(result);
  return (action: Action) => rightIn(decisions?.[actions.indexOf(action)]);
};

export const RightNote = <M>(h: Html.H<M>, right: Right) =>
  right.missing === null
    ? null
    : h.p.class("border-t px-4 py-2.5 text-xs text-muted-foreground").children(right.missing);
