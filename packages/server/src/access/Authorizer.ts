import { Access, type Errors, type Events, type Ids, TokenExtension } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { type CommitFailure, type CommitOutcome, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { Invalid, NotFound, type StoreFailure, type WithoutSqlError } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import { Forbidden, GrantCeilingExceeded, type Unauthenticated } from "./AccessErrors.ts";
import * as PermissionRules from "./PermissionRules.ts";
import type { ActionTargets } from "./PermissionRules.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { Caller, Principal } from "./PrincipalLoader.ts";
import { seenBy } from "./ResourceReads.ts";

export type { ActionTargets } from "./PermissionRules.ts";

/** What alloco does by itself, beside the actions a caller asks for. */
export type SystemAction =
  | "bootstrap.issue"
  | "bootstrap.complete"
  | "session.login"
  | "credential.used"
  | "token.revokeSelf";

/** An action paired with its exact targets. */
export type Need<A extends Access.Action> = {
  readonly [K in A]: { readonly action: K; readonly targets: ActionTargets[K] };
}[A];
export type Check = Need<Access.Action>;

/** A check read back from an operation's row, which was a `Check` when it was stored. */
export type RecordedCheck = Access.Check & Brand.Brand<"RecordedCheck">;
export const recorded = Brand.nominal<RecordedCheck>();

type Checks<C> = Arr.NonEmptyReadonlyArray<C>;

const proof: unique symbol = Symbol("alloco/access/Authorized");

/** Proof that `actor` was allowed `action` on `targets`: only this module can make one. */
export interface Authorized<
  A extends string,
  T,
  Who extends PrincipalLoader.Actor = PrincipalLoader.Actor,
> {
  readonly [proof]: A;
  readonly actor: Who;
  readonly action: A;
  readonly targets: T;
}

const mint = <A extends string, T, Who extends PrincipalLoader.Actor>(
  actor: Who,
  action: A,
  targets: T,
): Authorized<A, T, Who> => ({ [proof]: action, actor, action, targets });

export interface Seen<A> {
  readonly cursor: Events.Cursor;
  readonly value: A;
}

export type Refusal = Unauthenticated | Forbidden | GrantCeilingExceeded | NotFound;

export type RunFailure<E = never> =
  | WithoutSqlError<E | Refusal | SqlError.SqlError>
  | CommitFailure;

export type ReadFailure<E = never> =
  | WithoutSqlError<E | Unauthenticated | SqlError.SqlError>
  | StoreFailure;

/** The page where a token's owner adds what `decision` found it lacks, when adding it would do. */
const extendUrlOf = (actor: Caller, { extend }: PermissionRules.Decision) =>
  actor.kind !== "token" || extend === undefined
    ? undefined
    : TokenExtension.build({ tokenId: actor.tokenId, add: extend, reason: null });

const reasonOf = ({ extend = [], reason }: PermissionRules.Decision) =>
  reason === null || TokenExtension.fitsOneLink(extend)
    ? reason
    : `${reason} They are more than one approval link carries: if possible, ask for fewer places at once, or the owner can edit the token.`;

const capability = (
  actor: Caller,
  decision: PermissionRules.Decision,
): Access.CapabilityDecision => ({
  status: decision.status,
  reason: reasonOf(decision),
  missing: decision.missing,
  extendUrl: extendUrlOf(actor, decision) ?? null,
});

interface Decided {
  readonly check: Access.Check;
  readonly decision: PermissionRules.Decision;
}

/**
 * One refusal for every denied check. The first that no grant would lift decides alone. Otherwise
 * the token's owner could lift them all, and one link must carry the whole call through.
 */
const refusalOf = (denied: Checks<Decided>): Decided => {
  const [first] = denied;
  const final = denied.find(({ decision }) => decision.extend === undefined);
  if (final !== undefined) return final;
  const sentences = denied.flatMap(({ decision }) => decision.reason?.split(/(?<=\.) /u) ?? []);
  return {
    check: first.check,
    decision: {
      status: "deny",
      reason: Arr.dedupe(sentences).join(" "),
      missing: Arr.dedupe(denied.flatMap(({ decision }) => decision.missing)),
      extend: Arr.dedupe(denied.flatMap(({ decision }) => decision.extend ?? [])),
      cause: denied.every(({ decision }) => decision.cause === "ceiling") ? "ceiling" : "rights",
    },
  };
};

const encodeTargets = Schema.encodeEffect(Schema.fromJsonString(Access.Targets));

const notFound = (targets: Access.Targets) =>
  Effect.flatMap(Effect.orDie(encodeTargets(targets)), (resource) => NotFound.make({ resource }));

const forbidden = (actor: Caller, action: string, decision: PermissionRules.Decision) => {
  const extendUrl = extendUrlOf(actor, decision);
  return Forbidden.make({
    action,
    reason: reasonOf(decision) ?? "Missing rights.",
    missing: decision.missing,
    ...(extendUrl === undefined ? {} : { extendUrl }),
  });
};

export interface Reference {
  readonly id: Ids.AnyId;
  /** Where the request's body or query names it, for a refusal of that value and not of the call. */
  readonly field?: { readonly code: Errors.ValidationCode; readonly pointer: string } | undefined;
}

/** Fails unless the caller may read what `id` names: one it may not is one that does not exist. */
const seeReference = Effect.fn("Authorizer.seeReference")(function* (
  viewer: Viewer,
  { field, id }: Reference,
) {
  if ((yield* seenBy(viewer, id)) !== undefined) return;
  return yield* field === undefined
    ? NotFound.make({ resource: id })
    : Invalid.make({ ...field, detail: `${id} was not found.` });
});

/** Actions that only the place of their target decides. */
type PlacedAction =
  | "config.read"
  | "network.read"
  | "org.read"
  | "power.read"
  | "project.create"
  | "project.delete"
  | "project.update"
  | "role.list"
  | "unit.create";

interface MountedVolume {
  readonly projectId: Ids.ProjectId;
  readonly mounters: ReadonlyArray<{ readonly unitId: Ids.UnitId }>;
}

/** The caller in one snapshot of the database. */
const viewerOn = (sql: ReadSql["Service"], loaded: PrincipalLoader.Loaded, now: number) => {
  const { actor, subject, viewing } = loaded;
  const onSnapshot = Effect.provideService(ReadSql, sql);

  const decisionOf = (check: Access.Check) =>
    Effect.map(onSnapshot(PrincipalLoader.resolveFacts(check, actor.personId, now)), (facts) =>
      facts === undefined
        ? PermissionRules.NO_TARGET
        : PermissionRules.decide(subject, check.action, facts),
    );

  /** The one refusal for all of `checks`, or nothing when every one of them allows. */
  const refusedOf = Effect.fn("Authorizer.refusedOf")(function* (
    checks: ReadonlyArray<Access.Check>,
  ) {
    const denied: Array<Decided> = [];
    for (const check of checks) {
      const decision = yield* decisionOf(check);
      if (decision.status === "deny") denied.push({ check, decision });
    }
    return Arr.isReadonlyArrayNonEmpty(denied) ? refusalOf(denied) : undefined;
  });

  const demand = Effect.fn("Authorizer.demand")(function* (checks: ReadonlyArray<Access.Check>) {
    const refused = yield* refusedOf(checks);
    if (refused === undefined) return;
    const { check, decision } = refused;
    if (decision.cause === "target") return yield* notFound(check.targets);
    return yield* forbidden(actor, check.action, decision);
  });

  const reach = (scope: Access.Scope) =>
    Effect.map(onSnapshot(PrincipalLoader.resolvePlaces([scope])), (places) => {
      const place = places.get(scope);
      return place === undefined ? "none" : PermissionRules.reach(subject, place);
    });

  /**
   * Fails unless every one of `checks` allows, as every change must, and nobody changes anything
   * while viewing as someone else. Their own refusal comes first: it is what the viewer looks for.
   */
  const admit = Effect.fn("Authorizer.admit")(function* (checks: ReadonlyArray<Access.Check>) {
    const refused = yield* refusedOf(checks);
    if (refused !== undefined) {
      const { check, decision } = refused;
      if (decision.cause === "target") return yield* notFound(check.targets);
      if (decision.cause !== "ceiling") return yield* forbidden(actor, check.action, decision);
      const { action, extendUrl, missing } = forbidden(actor, check.action, decision);
      return yield* GrantCeilingExceeded.make({
        action,
        missing,
        ...(extendUrl === undefined ? {} : { extendUrl }),
      });
    }
    const [first] = checks;
    if (first !== undefined) {
      yield* asThemselves(
        loaded,
        first.action,
        "You are viewing as someone else, which is read-only. Exit the view to make changes.",
      );
    }
  });

  const allows = <A extends Access.Action>(action: A, targets: ActionTargets[A]) =>
    Effect.map(decisionOf({ action, targets }), ({ status }) => status === "allow");

  /** The places of `scopes` that `action` is allowed on, found with one query. */
  const allowedOn = <S extends Access.Scope>(action: PlacedAction, scopes: ReadonlyArray<S>) =>
    Effect.map(
      onSnapshot(PrincipalLoader.resolvePlaces(scopes)),
      (places): ReadonlySet<S> =>
        new Set(
          scopes.filter((scope) => {
            const place = places.get(scope);
            return (
              place !== undefined &&
              PermissionRules.decide(subject, action, { place }).status === "allow"
            );
          }),
        ),
    );

  const allowedUnits = (action: PlacedAction, units: ReadonlyArray<Ids.UnitId>) =>
    Effect.map(
      allowedOn(action, units.map(Access.unitScope)),
      (scopes): ReadonlySet<Ids.UnitId> =>
        new Set(units.filter((unit) => scopes.has(Access.unitScope(unit)))),
    );

  /** Those of `volumes` that `action` is allowed on: a volume is reached through its mounts, too. */
  const allowedVolumes = <V extends MountedVolume>(
    action: "backup.list" | "volume.read",
    volumes: ReadonlyArray<V>,
  ) =>
    Effect.map(
      onSnapshot(
        PrincipalLoader.resolvePlaces(
          volumes.flatMap(({ projectId, mounters }) => [
            Access.projectScope(projectId),
            ...mounters.map(({ unitId }) => Access.unitScope(unitId)),
          ]),
        ),
      ),
      (places) =>
        volumes.filter(({ projectId, mounters }) => {
          const place = places.get(Access.projectScope(projectId));
          const mounting = mounters.flatMap(
            ({ unitId }) => places.get(Access.unitScope(unitId)) ?? [],
          );
          return (
            place !== undefined &&
            PermissionRules.decide(subject, action, { place, mounters: mounting }).status ===
              "allow"
          );
        }),
    );

  /** Those of `scopes` the caller's grants reach at all. */
  const reachable = <S extends Access.Scope>(scopes: ReadonlyArray<S>) =>
    Effect.map(
      onSnapshot(PrincipalLoader.resolvePlaces(scopes)),
      (places): ReadonlySet<S> =>
        new Set(
          scopes.filter((scope) => {
            const place = places.get(scope);
            return place !== undefined && PermissionRules.reach(subject, place) !== "none";
          }),
        ),
    );

  return {
    actor,
    subject,
    viewing,
    /** When what this was read with ends by the clock; `null` for never. */
    expiresAt: loaded.expiresAt,
    /** The organisations whose changes can alter what the caller may do. */
    organisations: PermissionRules.organisationsAffecting(subject),
    organisationsSeen: PermissionRules.organisationsSeen(subject),
    /** What the caller holds on the node itself, in catalog order. */
    node: PermissionRules.nodePermissions(subject),
    decide: (check: Access.Check) =>
      Effect.map(decisionOf(check), (decision) => capability(actor, decision)),
    allows,
    allowedOn,
    allowedUnits,
    allowedVolumes,
    reachable,
    /** How far the caller's grants reach `scope`: `"none"` too when it is missing. */
    reach,
    reached: (scope: Access.Scope) =>
      Effect.flatMap(reach(scope), (reached) =>
        reached === "none" ? NotFound.make({ resource: scope }) : Effect.void,
      ),
    require: <A extends Access.Action>(action: A, targets: ActionTargets[A]) =>
      demand([{ action, targets }]),
    requireAll: (checks: Checks<Check>) => demand(checks),
    admit,
    /** A proof for `record`, for a stream that acts too often to be authorized each time. */
    prove: <A extends Access.Action>(action: A, targets: ActionTargets[A]) =>
      Effect.map(allows(action, targets), (allowed) =>
        allowed && viewing === null ? Option.some(mint(actor, action, targets)) : Option.none(),
      ),
  };
};

export type Viewer = ReturnType<typeof viewerOn>;

export const viewerOf = (loaded: PrincipalLoader.Loaded, now: number) =>
  ReadSql.useSync((sql) => viewerOn(sql, loaded, now));

const loadViewer = Effect.fn("Authorizer.loadViewer")(function* (principal: Principal) {
  // The clock is read in the snapshot: a credential that ends while it waits for one has ended.
  const now = yield* Clock.currentTimeMillis;
  const loaded = yield* PrincipalLoader.loadSubject(principal, now);
  return yield* viewerOf(loaded, now);
});

/** Refuses a caller viewing as someone else what only that person may have. */
export const asThemselves = (
  { viewing }: Pick<PrincipalLoader.Loaded, "viewing">,
  action: string,
  reason: string,
) => (viewing === null ? Effect.void : Forbidden.make({ action, reason, missing: [] }));

/** The `rights.changed` to publish with a commit that changes what someone may do on `scope`. */
export const rightsChanged = (change: {
  readonly scope: Events.EventScope;
  readonly resourceId: string | null;
}): Effect.Effect<Events.EventDraft> =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    type: "rights.changed",
    at: DateTime.makeUnsafe(now),
    scope: change.scope,
    resourceId: change.resourceId,
    revision: null,
    data: {},
  }));

type Proof<A extends Access.Action> = Authorized<A, ActionTargets[A], Caller>;
type Body<P, R, E> = (proof: P, viewer: Viewer) => Effect.Effect<CommitOutcome<R>, E, Tx>;
/** What runs without a caller to load. */
type ProvenBody<P, R, E> = (proof: P) => Effect.Effect<CommitOutcome<R>, E, Tx>;

export class Authorizer extends Context.Service<Authorizer>()("alloco/access/Authorizer", {
  make: Effect.gen(function* () {
    const commits = yield* CommitCoordinator;
    const readDb = yield* ReadDb;
    const events = yield* EventBus;

    /** Runs `body` in the transaction that decides on `needs`; the proof is of the first. */
    const runNeeding = <R, E>(
      principal: Principal,
      needs: (
        viewer: Viewer,
      ) => Effect.Effect<Checks<Check | RecordedCheck>, SqlError.SqlError, ReadSql>,
      body: Body<Authorized<Access.Action, Access.Targets, Caller>, R, E>,
    ) =>
      commits.commit(
        Effect.gen(function* () {
          const viewer = yield* loadViewer(principal);
          const checks = yield* needs(viewer);
          yield* viewer.admit(checks);
          const [{ action, targets }] = checks;
          return yield* body(mint(viewer.actor, action, targets), viewer);
        }),
      );

    const run = <A extends Access.Action, R, E>(
      principal: Principal,
      action: A,
      targets: ActionTargets[A],
      body: Body<Proof<A>, R, E>,
      options: {
        readonly additionalChecks?: ReadonlyArray<Check | RecordedCheck> | undefined;
      } = {},
    ) =>
      commits.commit(
        Effect.gen(function* () {
          const viewer = yield* loadViewer(principal);
          yield* viewer.admit([{ action, targets }, ...(options.additionalChecks ?? [])]);
          return yield* body(mint(viewer.actor, action, targets), viewer);
        }),
      );

    /** Commits what a proof already allows: a change made outside the database first. */
    const record = <A extends Access.Action, R, E>(
      allowed: Proof<A>,
      body: ProvenBody<Proof<A>, R, E>,
    ) => commits.commit(body(allowed));

    /** Runs `body` as alloco itself: no caller, and so no checks. */
    const runSystem = <A extends Access.Action | SystemAction, T extends Access.Targets, R, E>(
      reason: string,
      action: A,
      targets: T,
      body: ProvenBody<Authorized<A, T, PrincipalLoader.System>, R, E>,
    ) => commits.commit(body(mint({ kind: "system", reason }, action, targets)));

    /** Reads in one snapshot. */
    const read = <A, E>(
      principal: Principal,
      body: (viewer: Viewer) => Effect.Effect<A, E, ReadSql>,
    ): Effect.Effect<Seen<A>, ReadFailure<E>> =>
      readDb.snapshotRead(events.bootEpoch, Effect.flatMap(loadViewer(principal), body));

    /** Decides before a side effect outside the database, without waiting on the disk. */
    const authorize = <A extends Access.Action>(
      principal: Principal,
      action: A,
      targets: ActionTargets[A],
    ) =>
      read(principal, (viewer) =>
        Effect.as(viewer.admit([{ action, targets }]), mint(viewer.actor, action, targets)),
      ).pipe(Effect.map(({ value }) => value));

    /** Refuses what running `checks` would, and names in `referenced` the caller does not see. */
    const admits = (
      principal: Principal,
      checks: ReadonlyArray<Access.Check>,
      referenced: ReadonlyArray<Reference> = [],
    ) =>
      checks.length + referenced.length === 0
        ? Effect.void
        : read(principal, (viewer) =>
            Effect.andThen(
              viewer.admit(checks),
              Effect.forEach(referenced, (each) => seeReference(viewer, each), {
                concurrency: 1,
                discard: true,
              }),
            ),
          ).pipe(Effect.asVoid);

    const evaluate = (principal: Principal, checks: ReadonlyArray<Access.Check>) =>
      read(principal, (viewer) =>
        Effect.flatMap(PrincipalLoader.readKnown(checks), (withKnown) =>
          withKnown(Effect.forEach(checks, viewer.decide, { concurrency: 1 })),
        ),
      ).pipe(Effect.map(({ cursor, value }): Access.CheckResult => ({ cursor, decisions: value })));

    return { run, runNeeding, runSystem, authorize, record, admits, evaluate, read };
  }),
}) {}

export const layer = Layer.effect(Authorizer, Authorizer.make);
