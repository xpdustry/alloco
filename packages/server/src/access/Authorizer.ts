import type { Access, Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient, type SqlError } from "effect/sql";

import { EventBus } from "#events/EventBus.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import type { Conflict, Invalid, StoreFailure, WithoutSqlError, NotFound } from "#store/Errors.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";

import * as Allowances from "./Allowances.ts";
import * as Approvals from "./Approvals.ts";
import * as CanonicalRequest from "./CanonicalRequest.ts";
import {
  type ApprovalRejected,
  ApprovalRequired,
  type Forbidden,
  type GrantCeilingExceeded,
  type Unauthenticated,
} from "./Errors.ts";
import * as Policy from "./Policy.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import * as References from "./References.ts";
import type { ActionTargets, SystemAction } from "./Targets.ts";
import * as Versions from "./Versions.ts";

export { type Check, type RecordedCheck, recorded, type Viewer } from "./Policy.ts";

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
  /** Approval request ID authorizing this call when a token exceeded its own grants. */
  readonly requestId?: Ids.RequestId;
}

interface Mutation<R> {
  readonly result: R;
  readonly events?: ReadonlyArray<Events.EventDraft> | undefined;
  readonly hotUpdates?: ReadonlyArray<Effect.Effect<void>> | undefined;
}

export interface RunOptions {
  /** Single-use approval request ID to consume on retry. */
  readonly approval?: Ids.RequestId | undefined;
  /** Justification displayed to the token owner on an approval request. */
  readonly reason?: string | undefined;
  /** Arguments pinned by a one-hour session allowance; later calls must supply identical values. */
  readonly constraints?: Readonly<Record<string, string | number | boolean>> | undefined;
  /** Extra policy checks evaluated in the same transaction; any Deny or Ask applies to the entire call. */
  readonly additionalChecks?: ReadonlyArray<Policy.Check | Policy.RecordedCheck> | undefined;
}

export interface Seen<A> {
  readonly cursor: Events.Cursor;
  readonly value: A;
}

export type Refusal = Unauthenticated | Forbidden | GrantCeilingExceeded | NotFound;

export type RunFailure<E = never> =
  | WithoutSqlError<E | Refusal | ApprovalRejected | Conflict | SqlError.SqlError>
  | CommitFailure
  | ApprovalRequired;

export type ReadFailure<E = never> =
  | WithoutSqlError<E | Unauthenticated | SqlError.SqlError>
  | StoreFailure;

interface Shape {
  /**
   * Authorizes and executes `body` in one write transaction so standing, grants, and allowances
   * cannot change between check and mutation. Tokens exceeding their own grants (but within their
   * owner's) commit an approval request and fail with `ApprovalRequired`.
   */
  readonly run: <A extends Access.Action, R, E>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    payload: unknown,
    body: Body<A, R, E>,
    options?: RunOptions,
  ) => Effect.Effect<R, RunFailure<E>>;
  /**
   * Authorizes a call and spends any approval before external side effects run, returning a proof
   * for `record`. If the external step fails, the spent approval is not refunded.
   */
  readonly authorize: <A extends Access.Action>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    payload: unknown,
    options?: RunOptions,
  ) => Effect.Effect<Authorized<A, ActionTargets[A], PrincipalLoader.Caller>, RunFailure>;
  /** Commits database state for an external change already authorized via `authorize`. */
  readonly record: <A extends Access.Action, R, E>(
    proof: Authorized<A, ActionTargets[A], PrincipalLoader.Caller>,
    body: Body<A, R, E>,
  ) => Effect.Effect<R, WithoutSqlError<E> | CommitFailure>;
  /** Runs `body` as the system actor without caller authorization checks. */
  readonly runSystem: <A extends Access.Action | SystemAction, T extends Access.Targets, R, E>(
    reason: string,
    action: A,
    targets: T,
    body: (
      proof: Authorized<A, T, PrincipalLoader.System>,
    ) => Effect.Effect<Mutation<R>, E, SqlClient.SqlClient>,
  ) => Effect.Effect<R, WithoutSqlError<E> | CommitFailure>;
  /** Evaluates wire-supplied checks in a single read snapshot without mutating state. */
  readonly evaluate: (
    principal: PrincipalLoader.Principal,
    checks: ReadonlyArray<Access.Check>,
  ) => Effect.Effect<Access.CheckResult, Unauthenticated | StoreFailure>;
  /**
   * Verifies checks and referenced IDs in a read snapshot without mutating state. Allows calls
   * that `run` would turn into an approval request, and rejects unseen referenced IDs as
   * nonexistent.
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
  readonly read: <A, E>(
    principal: PrincipalLoader.Principal,
    body: (viewer: Policy.Viewer) => Effect.Effect<A, E, SqlClient.SqlClient>,
  ) => Effect.Effect<Seen<A>, ReadFailure<E>>;
  /**
   * Deletes invalidated session allowances inside the caller's transaction and returns the
   * `rights.changed` event to publish on commit.
   */
  readonly invalidateAllowances: (
    change: Allowances.RightsChange,
  ) => Effect.Effect<Events.EventDraft, SqlError.SqlError, SqlClient.SqlClient>;
}

export class Authorizer extends Context.Service<Authorizer, Shape>()("alloco/access/Authorizer") {}

type Settled<R> =
  | { readonly _tag: "ran"; readonly value: R }
  | { readonly _tag: "asked"; readonly requestId: Ids.RequestId };

/** Write-transaction callback restricted to `SqlClient` so no external I/O runs while holding the SQLite write lock. */
type Body<A extends Access.Action, R, E> = (
  proof: Authorized<A, ActionTargets[A], PrincipalLoader.Caller>,
) => Effect.Effect<Mutation<R>, E, SqlClient.SqlClient>;

const settle = <R>(settled: Settled<R>): Effect.Effect<R, ApprovalRequired> =>
  settled._tag === "ran"
    ? Effect.succeed(settled.value)
    : Effect.fail(ApprovalRequired.make({ requestId: settled.requestId }));

const mint = <A extends string, T, Who extends PrincipalLoader.Actor>(
  actor: Who,
  action: A,
  targets: T,
  requestId?: Ids.RequestId,
): Authorized<A, T, Who> => ({
  [proof]: action,
  actor,
  action,
  targets,
  ...(requestId === undefined ? {} : { requestId }),
});

const callOf = Effect.fn("Authorizer.callOf")(function* <A extends Access.Action>(
  principal: PrincipalLoader.Principal,
  action: A,
  targets: ActionTargets[A],
  payload: unknown,
  options: RunOptions,
) {
  const now = yield* Clock.currentTimeMillis;
  const constraints = options.constraints ?? {};
  const additionalChecks = options.additionalChecks ?? [];
  const pinnedConstraints =
    additionalChecks.length === 0 ? constraints : { ...constraints, _checks: additionalChecks };
  const call: Approvals.Call<A> = {
    loaded: yield* PrincipalLoader.loadSubject(principal, now),
    action,
    targets,
    additionalChecks,
    targetsJson: yield* CanonicalRequest.encode(targets),
    constraintsJson: yield* CanonicalRequest.encode(pinnedConstraints),
    canonical: yield* CanonicalRequest.encodeSecret({ action, targets, payload, constraints }),
    pinned: Versions.targetsOf([{ action, targets }, ...additionalChecks]),
    approval: options.approval,
    reason: options.reason,
    now,
  };
  return call;
});

const decided = Effect.fn("Authorizer.decided")(function* (
  loaded: PrincipalLoader.Loaded,
  now: number,
  checks: Arr.NonEmptyReadonlyArray<Access.Check>,
) {
  const decision = yield* Policy.decideAll(loaded, now, checks);
  if (decision.status === "deny") {
    const [{ action, targets }] = checks;
    const targetsJson = yield* CanonicalRequest.encode(targets);
    return yield* Policy.refusal(action, targetsJson, decision);
  }
  return decision;
});

const make = Effect.gen(function* () {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const keyRing = yield* KeyRing;
  const events = yield* EventBus;

  const admit = Effect.fn("Authorizer.admit")(function* (call: Approvals.Call) {
    const decision = yield* decided(call.loaded, call.now, [
      { action: call.action, targets: call.targets },
      ...call.additionalChecks,
    ]);
    if (decision.status === "allow") {
      return { _tag: "admitted" as const, requestId: undefined };
    }
    const allowance = yield* Approvals.allowanceFor(call);
    if (allowance !== undefined) {
      return { _tag: "admitted" as const, requestId: allowance };
    }
    if (call.approval !== undefined) {
      yield* Approvals.spend(keyRing, call, call.approval);
      return { _tag: "admitted" as const, requestId: call.approval };
    }
    return { _tag: "asked" as const, ...(yield* Approvals.ask(keyRing, call)) };
  });

  const attempt = Effect.fn("Authorizer.attempt")(function* <A extends Access.Action, R, E>(
    principal: PrincipalLoader.Principal,
    action: A,
    targets: ActionTargets[A],
    payload: unknown,
    body: Body<A, R, E>,
    options: RunOptions,
  ) {
    const call = yield* callOf(principal, action, targets, payload, options);
    const admitted = yield* admit(call);
    if (admitted._tag === "asked") {
      const asked: Mutation<Settled<R>> = {
        result: { _tag: "asked", requestId: admitted.requestId },
        events: [admitted.changed],
      };
      return asked;
    }
    const mutation = yield* body(mint(call.loaded.actor, action, targets, admitted.requestId));
    const ran: Mutation<Settled<R>> = {
      ...mutation,
      result: { _tag: "ran", value: mutation.result },
    };
    return ran;
  });

  const run: Shape["run"] = (principal, action, targets, payload, body, options = {}) =>
    commits
      .commit(attempt(principal, action, targets, payload, body, options))
      .pipe(Effect.flatMap(settle));

  const authorize: Shape["authorize"] = (principal, action, targets, payload, options) =>
    run(principal, action, targets, payload, (proof) => Effect.succeed({ result: proof }), options);

  const record: Shape["record"] = (proof, body) => commits.commit(body(proof));

  const runSystem: Shape["runSystem"] = (reason, action, targets, body) =>
    commits.commit(body(mint({ kind: "system", reason }, action, targets)));

  const readAs = <A, E>(
    principal: PrincipalLoader.Principal,
    body: (loaded: PrincipalLoader.Loaded, now: number) => Effect.Effect<A, E, SqlClient.SqlClient>,
  ) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      readDb.snapshotRead(
        events.bootEpoch,
        Effect.flatMap(PrincipalLoader.loadSubject(principal, now), (loaded) => body(loaded, now)),
      ),
    );

  const read: Shape["read"] = (principal, body) =>
    readAs(principal, (loaded, now) =>
      Effect.flatMap(Policy.viewerOf(loaded, now), (viewer) => body(viewer)),
    ).pipe(Effect.map(({ cursor, value }) => ({ cursor, value })));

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
      return Effect.forEach(checks, (check) => Effect.map(decide(check), Policy.capability), {
        concurrency: 1,
      });
    }).pipe(Effect.map(({ cursor, value }) => ({ cursor, decisions: value })));

  return Authorizer.of({
    run,
    authorize,
    record,
    runSystem,
    admits,
    sees,
    evaluate,
    read,
    invalidateAllowances: Allowances.invalidate,
  });
});

export const layer = Layer.effect(Authorizer, make);
