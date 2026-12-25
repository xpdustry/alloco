import type { Access, Events } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import type * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { SqlError } from "effect/sql";

import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import type { Invalid, StoreFailure, WithoutSqlError, NotFound } from "#store/StoreErrors.ts";
import type { Tx } from "#store/WriteSql.ts";

import type { Forbidden, GrantCeilingExceeded, Unauthenticated } from "./AccessErrors.ts";
import * as Policy from "./AccessPolicy.ts";
import type { ActionTargets, SystemAction } from "./ActionTargets.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import * as References from "./ResourceVisibility.ts";

export { type Check, type RecordedCheck, recorded, type Viewer } from "./AccessPolicy.ts";

const proof: unique symbol = Symbol("alloco/access/Authorized");

/**
 * Opaque capability token proving the authorizer approved `actor` for `action` on `targets`;
 * only this module can mint one.
 */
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

interface Mutation<R> {
  readonly result: R;
  readonly events?: ReadonlyArray<Events.EventDraft> | undefined;
  readonly hotUpdates?: ReadonlyArray<Effect.Effect<void>> | undefined;
}

interface RunOptions {
  /** Extra policy checks evaluated in the same transaction; any denial applies to the entire call. */
  readonly additionalChecks?: ReadonlyArray<Policy.Check | Policy.RecordedCheck> | undefined;
}

/** An action on its target, as `runNeeding` is told a call takes them. */
export interface Need<A extends Access.Action> {
  readonly action: A;
  readonly targets: ActionTargets[A];
}

export interface Seen<A> {
  readonly cursor: Events.Cursor;
  readonly value: A;
}

/** Decides on an action in the snapshot being read, answering a proof for `record` when allowed. */
type Prove = <A extends Access.Action>(
  action: A,
  targets: ActionTargets[A],
) => Effect.Effect<
  Option.Option<Authorized<A, ActionTargets[A], PrincipalLoader.Caller>>,
  SqlError.SqlError,
  ReadSql
>;

interface Watched<A> extends Seen<A> {
  /** When the credential the body was read with ends by the clock; `null` for never. */
  readonly expiresAt: number | null;
}

export type Refusal = Unauthenticated | Forbidden | GrantCeilingExceeded | NotFound;

export type RunFailure<E = never> =
  | WithoutSqlError<E | Refusal | SqlError.SqlError>
  | CommitFailure;

export type ReadFailure<E = never> =
  | WithoutSqlError<E | Unauthenticated | SqlError.SqlError>
  | StoreFailure;

interface Shape {
  readonly run: <A extends Access.Action, R, E>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    body: Body<A, R, E>,
    options?: RunOptions,
  ) => Effect.Effect<R, RunFailure<E>>;
  readonly runRecorded: <R, E>(
    principal: PrincipalLoader.Principal,
    checks: Arr.NonEmptyReadonlyArray<Policy.Check | Policy.RecordedCheck>,
    body: (
      proof: Authorized<Access.Action, Access.Targets, PrincipalLoader.Caller>,
    ) => Effect.Effect<Mutation<R>, E, Tx>,
  ) => Effect.Effect<R, RunFailure<E>>;
  readonly runNeeding: <A extends Access.Action, R, E>(
    principal: PrincipalLoader.Principal,
    needs: (
      viewer: Policy.Viewer,
    ) => Effect.Effect<Arr.NonEmptyReadonlyArray<Need<A>>, SqlError.SqlError, ReadSql>,
    body: Body<A, R, E>,
  ) => Effect.Effect<R, RunFailure<E>>;
  /** Authorizes a call before external side effects run, returning a proof for `record`. */
  readonly authorize: <A extends Access.Action>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    options?: RunOptions,
  ) => Effect.Effect<Authorized<A, ActionTargets[A], PrincipalLoader.Caller>, RunFailure>;
  /**
   * As `authorize`, decided in a read snapshot and committing nothing: for a side effect that must
   * not wait on the disk, as a command stopping a server whose disk is full.
   */
  readonly vouch: <A extends Access.Action>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
  ) => Effect.Effect<Authorized<A, ActionTargets[A], PrincipalLoader.Caller>, ReadFailure<Refusal>>;
  /** Commits database state for an external change already authorized via `authorize`, `vouch` or `watch`. */
  readonly record: <A extends Access.Action, R, E>(
    proof: Authorized<A, ActionTargets[A], PrincipalLoader.Caller>,
    body: Body<A, R, E>,
  ) => Effect.Effect<R, WithoutSqlError<E> | CommitFailure>;
  /** Runs `body` as the system actor without caller authorization checks. */
  readonly runSystem: <A extends Access.Action | SystemAction, T extends Access.Targets, R, E>(
    reason: string,
    action: A,
    targets: T,
    body: (proof: Authorized<A, T, PrincipalLoader.System>) => Effect.Effect<Mutation<R>, E, Tx>,
  ) => Effect.Effect<R, WithoutSqlError<E> | CommitFailure>;
  /** Evaluates wire-supplied checks in a single read snapshot without mutating state. */
  readonly evaluate: (
    principal: PrincipalLoader.Principal,
    checks: ReadonlyArray<Access.Check>,
  ) => Effect.Effect<Access.CheckResult, Unauthenticated | StoreFailure>;
  /**
   * Verifies a change's checks and referenced IDs in a read snapshot before the change is run,
   * without mutating state, and rejects unseen referenced IDs as nonexistent.
   */
  readonly admits: (
    principal: PrincipalLoader.Principal,
    checks: Arr.NonEmptyReadonlyArray<Access.Check>,
    referenced?: ReadonlyArray<References.Reference>,
  ) => Effect.Effect<void, Refusal | Invalid | StoreFailure>;
  /** Rejects referenced IDs the caller cannot reach as nonexistent without mutating state. */
  readonly sees: (
    principal: PrincipalLoader.Principal,
    referenced: ReadonlyArray<References.Reference>,
  ) => Effect.Effect<void, Unauthenticated | NotFound | Invalid | StoreFailure>;
  /** Reads in one snapshot. */
  readonly read: <A, E>(
    principal: PrincipalLoader.Principal,
    body: (viewer: Policy.Viewer) => Effect.Effect<A, E, ReadSql>,
  ) => Effect.Effect<Seen<A>, ReadFailure<E>>;
  /**
   * Reads a stream's standing in one snapshot, and says when its credential ends. A stream that
   * acts too often to take the write lock each time gets its proof from `prove`.
   */
  readonly watch: <A, E>(
    principal: PrincipalLoader.Principal,
    body: (viewer: Policy.Viewer, prove: Prove) => Effect.Effect<A, E, ReadSql>,
  ) => Effect.Effect<Watched<A>, ReadFailure<E>>;
}

export class Authorizer extends Context.Service<Authorizer, Shape>()("alloco/access/Authorizer") {}

type Body<A extends Access.Action, R, E> = (
  proof: Authorized<A, ActionTargets[A], PrincipalLoader.Caller>,
) => Effect.Effect<Mutation<R>, E, Tx>;

const mint = <A extends string, T, Who extends PrincipalLoader.Actor>(
  actor: Who,
  action: A,
  targets: T,
): Authorized<A, T, Who> => ({ [proof]: action, actor, action, targets });

export interface RightsChange {
  readonly scope: Events.EventScope;
  readonly resourceId: string;
}

/** The `rights.changed` to publish with a commit that changes what someone may do on `scope`. */
export const rightsChanged = (change: RightsChange): Effect.Effect<Events.EventDraft> =>
  Effect.map(Clock.currentTimeMillis, (now) => ({
    type: "rights.changed",
    at: DateTime.makeUnsafe(now),
    scope: change.scope,
    resourceId: change.resourceId,
    revision: null,
    data: {},
  }));

/**
 * Every change passes here, and nobody makes one while viewing as someone else. Their own refusal
 * comes first, so the viewer is told what they would be.
 */
const decided = Effect.fn("Authorizer.decided")(function* (
  loaded: PrincipalLoader.Loaded,
  now: number,
  checks: Arr.NonEmptyReadonlyArray<Access.Check>,
) {
  const { check, decision } = yield* Policy.decideAll(loaded, now, checks);
  if (decision.status === "deny") return yield* Policy.refuse(loaded.actor, check, decision);
  yield* Policy.asThemselves(
    loaded,
    check.action,
    "You are viewing as someone else, which is read-only. Exit the view to make changes.",
  );
});

/** Allows what `decided` does: nobody acts while viewing as someone else. */
const proverOf =
  (loaded: PrincipalLoader.Loaded, now: number): Prove =>
  (action, targets) =>
    Effect.map(Policy.decisionOf(loaded, now)({ action, targets }), ({ status }) =>
      status === "allow" && loaded.viewing === null
        ? Option.some(mint(loaded.actor, action, targets))
        : Option.none(),
    );

const make = Effect.gen(function* () {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const events = yield* EventBus;

  const attempt = Effect.fn("Authorizer.attempt")(function* <A extends Access.Action, R, E>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    body: Body<A, R, E>,
    options: RunOptions,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const loaded = yield* PrincipalLoader.loadSubject(principal, now);
    yield* decided(loaded, now, [{ action, targets }, ...(options.additionalChecks ?? [])]);
    return yield* body(mint(loaded.actor, action, targets));
  });

  const run: Shape["run"] = (principal, action, targets, body, options = {}) =>
    commits.commit(attempt(principal, action, targets, body, options));

  const runRecorded: Shape["runRecorded"] = (principal, checks, body) =>
    commits.commit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const loaded = yield* PrincipalLoader.loadSubject(principal, now);
        yield* decided(loaded, now, checks);
        const [{ action, targets }] = checks;
        return yield* body(mint(loaded.actor, action, targets));
      }),
    );

  const runNeeding: Shape["runNeeding"] = (principal, needs, body) =>
    commits.commit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const loaded = yield* PrincipalLoader.loadSubject(principal, now);
        const checks = yield* Effect.flatMap(Policy.viewerOf(loaded, now), needs);
        yield* decided(loaded, now, checks);
        const [{ action, targets }] = checks;
        return yield* body(mint(loaded.actor, action, targets));
      }),
    );

  const authorize: Shape["authorize"] = (principal, action, targets, options) =>
    run(principal, action, targets, (proof) => Effect.succeed({ result: proof }), options);

  const record: Shape["record"] = (proof, body) => commits.commit(body(proof));

  const runSystem: Shape["runSystem"] = (reason, action, targets, body) =>
    commits.commit(body(mint({ kind: "system", reason }, action, targets)));

  const readAs = <A, E>(
    principal: PrincipalLoader.Principal,
    body: (loaded: PrincipalLoader.Loaded, now: number) => Effect.Effect<A, E, ReadSql>,
  ) =>
    // The clock is read in the snapshot: a credential expiring while it waits for one is expired.
    readDb.snapshotRead(
      events.bootEpoch,
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.flatMap(PrincipalLoader.loadSubject(principal, now), (loaded) => body(loaded, now)),
      ),
    );

  const vouch: Shape["vouch"] = (principal, action, targets) =>
    Effect.map(
      readAs(principal, (loaded, now) =>
        Effect.as(decided(loaded, now, [{ action, targets }]), mint(loaded.actor, action, targets)),
      ),
      ({ value }) => value,
    );

  const watch: Shape["watch"] = (principal, body) =>
    readAs(principal, (loaded, now) =>
      Effect.flatMap(Policy.viewerOf(loaded, now), (viewer) =>
        Effect.map(body(viewer, proverOf(loaded, now)), (value) => ({
          value,
          expiresAt: loaded.expiresAt,
        })),
      ),
    ).pipe(Effect.map(({ cursor, value: seen }) => ({ cursor, ...seen })));

  const read: Shape["read"] = (principal, body) =>
    Effect.map(watch(principal, body), ({ cursor, value }) => ({ cursor, value }));

  const seenBy = (
    loaded: PrincipalLoader.Loaded,
    now: number,
    referenced: ReadonlyArray<References.Reference>,
  ) =>
    Effect.flatMap(Policy.viewerOf(loaded, now), (viewer) =>
      Effect.forEach(referenced, (id) => References.seen(viewer, id), {
        concurrency: 1,
        discard: true,
      }),
    );

  const admits: Shape["admits"] = (principal, checks, referenced = []) =>
    Effect.asVoid(
      readAs(principal, (loaded, now) =>
        Effect.andThen(decided(loaded, now, checks), seenBy(loaded, now, referenced)),
      ),
    );

  const sees: Shape["sees"] = (principal, referenced) =>
    referenced.length === 0
      ? Effect.void
      : Effect.asVoid(readAs(principal, (loaded, now) => seenBy(loaded, now, referenced)));

  const evaluate: Shape["evaluate"] = (principal, checks) =>
    readAs(principal, (loaded, now) => {
      const decide = Policy.decisionOf(loaded, now);
      return Effect.forEach(
        checks,
        (check) =>
          Effect.map(decide(check), (decision) => Policy.capability(loaded.actor, decision)),
        { concurrency: 1 },
      );
    }).pipe(Effect.map(({ cursor, value }) => ({ cursor, decisions: value })));

  return Authorizer.of({
    run,
    runRecorded,
    runNeeding,
    authorize,
    vouch,
    record,
    runSystem,
    admits,
    sees,
    evaluate,
    read,
    watch,
  });
});

export const layer = Layer.effect(Authorizer, make);
