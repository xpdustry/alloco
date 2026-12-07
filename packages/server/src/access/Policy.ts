import type { Access, Ids } from "@alloco/contract";
import * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";
import { SqlClient, type SqlError } from "effect/sql";

import { NotFound } from "#store/Errors.ts";

import * as CanonicalRequest from "./CanonicalRequest.ts";
import { Forbidden, GrantCeilingExceeded } from "./Errors.ts";
import * as PermissionMatrix from "./PermissionMatrix.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { ActionTargets } from "./Targets.ts";

/** Action paired with its exact target shape. */
export type Check = {
  readonly [A in Access.Action]: { readonly action: A; readonly targets: ActionTargets[A] };
}[Access.Action];

/** Stored check previously validated as a `Check`; construct only via `recorded`. */
export type RecordedCheck = Access.Check & Brand.Brand<"RecordedCheck">;
export const recorded = Brand.nominal<RecordedCheck>();

/** Caller view bound to a single read snapshot's `SqlClient` connection. */
export interface Viewer {
  readonly actor: PrincipalLoader.Caller;
  /** `"all"` for node admins, or the set of organisation IDs affecting the caller's rights. */
  readonly organisations: "all" | ReadonlySet<Ids.OrgId>;
  /** `"all"` for node admins, or the organisations the caller sees: a token's within its owner's. */
  readonly organisationsSeen: "all" | ReadonlySet<Ids.OrgId>;
  readonly decide: (
    check: Check | RecordedCheck,
  ) => Effect.Effect<Access.CapabilityDecision, SqlError.SqlError>;
  /** Returns how far the caller's grants reach `scope` (`"none"` if missing). */
  readonly reach: (scope: Access.Scope) => Effect.Effect<PermissionMatrix.Reach, SqlError.SqlError>;
  /** Fails with `NotFound` unless the caller reaches `scope`. */
  readonly reached: (scope: Access.Scope) => Effect.Effect<void, NotFound | SqlError.SqlError>;
  /** Requires `allow` for a read; tokens beyond their grants fail with `Forbidden` rather than asking. */
  readonly require: <A extends Access.Action>(
    action: A,
    targets: ActionTargets[A],
  ) => Effect.Effect<void, Forbidden | NotFound | SqlError.SqlError>;
}

export const capability = ({
  missing,
  reason,
  status,
}: PermissionMatrix.Decision): Access.CapabilityDecision => ({ status, reason, missing });

export const decisionOf =
  (loaded: PrincipalLoader.Loaded, now: number) =>
  ({ action, targets }: Access.Check) =>
    Effect.flatMap(PrincipalLoader.ownsTarget(loaded.actor, action, targets, now), (owns) =>
      owns
        ? Effect.map(PrincipalLoader.resolveFacts(action, targets, now), (facts) =>
            facts === undefined
              ? PermissionMatrix.NO_TARGET
              : PermissionMatrix.decide(loaded.subject, action, facts),
          )
        : Effect.succeed(PermissionMatrix.NO_TARGET),
    );

/** Evaluates all checks with precedence: first `deny`, then first `ask`, then `allow`. */
export const decideAll = Effect.fn("Policy.decideAll")(function* (
  loaded: PrincipalLoader.Loaded,
  now: number,
  checks: ReadonlyArray<Access.Check>,
) {
  const decide = decisionOf(loaded, now);
  let asked: PermissionMatrix.Decision | undefined;
  let allowed: PermissionMatrix.Decision = PermissionMatrix.NO_TARGET;
  for (const check of checks) {
    const decision = yield* decide(check);
    if (decision.status === "deny") return decision;
    if (decision.status === "ask" && asked === undefined) asked = decision;
    if (decision.status === "allow") allowed = decision;
  }
  return asked ?? allowed;
});

export const refusal = (
  action: Access.Action,
  targetsJson: string,
  decision: PermissionMatrix.Decision,
) => {
  if (decision.cause === "target") {
    return NotFound.make({ resource: targetsJson });
  }
  return decision.cause === "ceiling"
    ? GrantCeilingExceeded.make({ action, missing: decision.missing })
    : Forbidden.make({
        action,
        reason: decision.reason ?? "Missing rights.",
        missing: decision.missing,
      });
};

export const viewerOf = (loaded: PrincipalLoader.Loaded, now: number) =>
  SqlClient.SqlClient.useSync((sql) => viewerOn(sql, loaded, now));

const viewerOn = (
  sql: SqlClient.SqlClient,
  loaded: PrincipalLoader.Loaded,
  now: number,
): Viewer => {
  const onSnapshot = Effect.provideService(SqlClient.SqlClient, sql);
  const decide = (check: Access.Check) => onSnapshot(decisionOf(loaded, now)(check));
  const reach: Viewer["reach"] = (scope) =>
    Effect.map(onSnapshot(PrincipalLoader.resolvePlaces([scope])), (places) => {
      const place = places.get(scope);
      return place === undefined ? "none" : PermissionMatrix.reach(loaded.subject, place);
    });
  return {
    actor: loaded.actor,
    organisations: PermissionMatrix.organisationsAffecting(loaded.subject),
    organisationsSeen: PermissionMatrix.organisationsSeen(loaded.subject),
    reach,
    reached: (scope) =>
      Effect.flatMap(reach(scope), (reached) =>
        reached === "none" ? NotFound.make({ resource: scope }) : Effect.void,
      ),
    decide: (check) => Effect.map(decide(check), capability),
    require: Effect.fn("Policy.require")(function* (action, targets) {
      const decision = yield* decide({ action, targets });
      if (decision.cause === "target") {
        return yield* NotFound.make({ resource: yield* CanonicalRequest.encode(targets) });
      }
      if (decision.status !== "allow") {
        return yield* Forbidden.make({
          action,
          reason: decision.reason ?? "Missing rights.",
          missing: decision.missing,
        });
      }
    }),
  };
};
