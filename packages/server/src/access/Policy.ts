import type { Access, Ids } from "@alloco/contract";
import { TokenExtension } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";

import { NotFound } from "#store/Errors.ts";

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
  /** Set while the caller sees the node as `actor` without being them. */
  readonly viewing: PrincipalLoader.Viewing | null;
  /** `"all"` for a caller holding something on the node, or the organisations affecting its rights. */
  readonly organisations: "all" | ReadonlySet<Ids.OrgId>;
  /** `"all"` for a caller holding something on the node, or the organisations it sees: a token's within its owner's. */
  readonly organisationsSeen: "all" | ReadonlySet<Ids.OrgId>;
  /** What the caller holds on the node itself. */
  readonly node: Access.Levels;
  readonly decide: (
    check: Check | RecordedCheck,
  ) => Effect.Effect<Access.CapabilityDecision, SqlError.SqlError>;
  /** Returns how far the caller's grants reach `scope` (`"none"` if missing). */
  readonly reach: (scope: Access.Scope) => Effect.Effect<PermissionMatrix.Reach, SqlError.SqlError>;
  /** Fails with `NotFound` unless the caller reaches `scope`. */
  readonly reached: (scope: Access.Scope) => Effect.Effect<void, NotFound | SqlError.SqlError>;
  readonly require: <A extends Access.Action>(
    action: A,
    targets: ActionTargets[A],
  ) => Effect.Effect<void, Forbidden | NotFound | SqlError.SqlError>;
}

/** The page where a token's owner adds what `decision` found it lacks, when adding it would do. */
const extendUrlOf = (actor: PrincipalLoader.Caller, decision: PermissionMatrix.Decision) =>
  actor.kind !== "token" || decision.extend === undefined
    ? undefined
    : TokenExtension.build({ tokenId: actor.tokenId, add: decision.extend, reason: null });

export const capability = (
  actor: PrincipalLoader.Caller,
  decision: PermissionMatrix.Decision,
): Access.CapabilityDecision => ({
  status: decision.status,
  reason: decision.reason,
  missing: decision.missing,
  extendUrl: extendUrlOf(actor, decision) ?? null,
});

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

const rightKey = (right: Access.MissingRight) =>
  right.kind === "level"
    ? `${right.category}:${right.level}@${right.scope}`
    : right.kind === "membership"
      ? `member@${right.scope}`
      : right.kind;

interface Decided {
  readonly check: Access.Check;
  readonly decision: PermissionMatrix.Decision;
}

/**
 * One refusal for every denied check. A check no grant would lift decides alone: the first of
 * them. Otherwise every denied check is a token's that its owner could extend, and the refusal
 * names what all of them lack, so one link carries the whole call through.
 */
const refusalOf = (denied: Arr.NonEmptyReadonlyArray<Decided>): Decided => {
  const [first] = denied;
  const beyondGrants = Arr.findFirst(denied, ({ decision }) => decision.extend === undefined);
  if (Option.isSome(beyondGrants)) return beyondGrants.value;
  return {
    check: first.check,
    decision: {
      ...first.decision,
      missing: Arr.dedupeWith(
        Arr.flatMap(denied, ({ decision }) => decision.missing),
        (left, right) => rightKey(left) === rightKey(right),
      ),
      extend: Arr.flatMap(denied, ({ decision }) => decision.extend ?? []),
      cause: Arr.every(denied, ({ decision }) => decision.cause === "ceiling")
        ? "ceiling"
        : "rights",
    },
  };
};

/** Evaluates all checks, every one of which must be allowed; `refusalOf` says how denials answer. */
export const decideAll = Effect.fn("Policy.decideAll")(function* (
  loaded: PrincipalLoader.Loaded,
  now: number,
  checks: Arr.NonEmptyReadonlyArray<Access.Check>,
) {
  const decide = decisionOf(loaded, now);
  const decided = yield* Effect.forEach(
    checks,
    (check) => Effect.map(decide(check), (decision): Decided => ({ check, decision })),
    { concurrency: 1 },
  );
  const denied = Arr.filter(decided, ({ decision }) => decision.status === "deny");
  return Arr.isReadonlyArrayNonEmpty(denied) ? refusalOf(denied) : Arr.headNonEmpty(decided);
});

const byKey = Order.mapInput(Order.String, ([key]: readonly [string, unknown]) => key);

const sorted = (value: unknown): unknown => {
  if (Arr.isArray(value)) return Arr.map(value, sorted);
  if (!Predicate.isReadonlyObject(value)) return value;
  const entries = Arr.filter(Record.toEntries(value), ([, field]) => field !== undefined);
  return Record.fromEntries(
    Arr.map(Arr.sort(entries, byKey), ([key, field]) => [key, sorted(field)] as const),
  );
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** `targets` as JSON with its keys sorted: what a refusal names as not found. */
const spelled = (targets: Access.Targets) => Effect.orDie(encodeJson(sorted(targets)));

const forbidden = (
  actor: PrincipalLoader.Caller,
  action: Access.Action,
  decision: PermissionMatrix.Decision,
) => {
  const extendUrl = extendUrlOf(actor, decision);
  return Forbidden.make({
    action,
    reason: decision.reason ?? "Missing rights.",
    missing: decision.missing,
    ...(extendUrl === undefined ? {} : { extendUrl }),
  });
};

/** Fails as a denied `decision` on a change is refused: not found, beyond the grant ceiling, or forbidden. */
export const refuse = Effect.fn("Policy.refuse")(function* (
  actor: PrincipalLoader.Caller,
  { action, targets }: Access.Check,
  decision: PermissionMatrix.Decision,
) {
  if (decision.cause === "target") {
    return yield* NotFound.make({ resource: yield* spelled(targets) });
  }
  if (decision.cause !== "ceiling") return yield* forbidden(actor, action, decision);
  const extendUrl = extendUrlOf(actor, decision);
  return yield* GrantCeilingExceeded.make({
    action,
    missing: decision.missing,
    ...(extendUrl === undefined ? {} : { extendUrl }),
  });
});

/**
 * Refuses what a caller viewing as someone else may not have, though that person would: any
 * change, what is theirs alone, and a way into a server.
 */
export const asThemselves = (
  { viewing }: Pick<PrincipalLoader.Loaded, "viewing">,
  action: string,
  reason: string,
) => (viewing === null ? Effect.void : Forbidden.make({ action, reason, missing: [] }));

/** The caller's view of one snapshot. */
export const viewerOf = (loaded: PrincipalLoader.Loaded, now: number) =>
  SqlClient.SqlClient.useSync((sql) => viewerOn(sql, loaded, now));

const holderOf = (subject: PermissionMatrix.Subject): ReadonlyArray<PermissionMatrix.Holder> =>
  subject.kind === "person" ? [subject.holder] : [subject.own, subject.owner];

/** What `subject` holds on the node: for a token, the lesser of its own and its owner's. */
const nodeLevels = (subject: PermissionMatrix.Subject): Access.Levels => {
  const [first, ...rest] = Arr.map(holderOf(subject), PermissionMatrix.nodeLevels);
  return Arr.reduce(rest, first ?? PermissionMatrix.NO_LEVELS, (held, other) =>
    Record.map(held, (level, category) =>
      PermissionMatrix.rank(level) <= PermissionMatrix.rank(other[category])
        ? level
        : other[category],
    ),
  );
};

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
    viewing: loaded.viewing,
    organisations: PermissionMatrix.organisationsAffecting(loaded.subject),
    organisationsSeen: PermissionMatrix.organisationsSeen(loaded.subject),
    node: nodeLevels(loaded.subject),
    reach,
    reached: (scope) =>
      Effect.flatMap(reach(scope), (reached) =>
        reached === "none" ? NotFound.make({ resource: scope }) : Effect.void,
      ),
    decide: (check) => Effect.map(decide(check), (decision) => capability(loaded.actor, decision)),
    require: Effect.fn("Policy.require")(function* (action, targets) {
      const decision = yield* decide({ action, targets });
      if (decision.cause === "target") {
        return yield* NotFound.make({ resource: yield* spelled(targets) });
      }
      if (decision.status === "deny") return yield* forbidden(loaded.actor, action, decision);
    }),
  };
};
