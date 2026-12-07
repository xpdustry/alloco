/**
 * Gates engine-dependent API routes so they return 503 while Docker is offline or rootless,
 * before taking locks or journaling operations.
 * Enforces a strict check order: authentication (401), then route visibility and authorization
 * (404/403), and only then engine readiness (503) so unauthorized callers never learn engine state.
 */
import { type Access, Errors } from "@alloco/contract";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { Authorizer } from "#access/Authorizer.ts";
import type { ApprovalRequired } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { Reference } from "#access/References.ts";
import { EngineWatcher } from "#lifecycle/EngineWatcher.ts";

import { type Known, problems, settledOnEngine } from "./ProblemMap.ts";

type Checks<E> =
  | Arr.NonEmptyReadonlyArray<Access.Check>
  | Effect.Effect<Arr.NonEmptyReadonlyArray<Access.Check>, E>;

export const make = Effect.gen(function* () {
  const watcher = yield* EngineWatcher;
  const authorizer = yield* Authorizer;

  const ready = Effect.flatMap(watcher.status, (status) =>
    status === "ready" ? Effect.void : Effect.fail(Errors.EngineOffline.make({})),
  );

  const admitted = <E extends Known>(
    principal: Principal,
    checks: Checks<E>,
    referenced: ReadonlyArray<Reference>,
  ) =>
    problems(
      Effect.isEffect(checks)
        ? Effect.flatMap(checks, (each) => authorizer.admits(principal, each, referenced))
        : authorizer.admits(principal, checks, referenced),
    );

  /** Runs authorization and visibility checks first, then checks engine readiness, then invokes `call`. */
  const gated = <CE extends Known, A, E extends Known>(
    principal: Principal,
    checks: Checks<CE>,
    call: Effect.Effect<A, E | ApprovalRequired>,
    referenced: ReadonlyArray<Reference> = [],
  ) =>
    Effect.andThen(
      admitted(principal, checks, referenced),
      Effect.andThen(ready, settledOnEngine(call)),
    );

  /** Checks authorization and engine readiness without running an effect, for handlers that conditionally use the engine. */
  const required = (
    principal: Principal,
    checks: Arr.NonEmptyReadonlyArray<Access.Check>,
    referenced: ReadonlyArray<Reference> = [],
  ) => Effect.andThen(authorizer.admits(principal, checks, referenced), watcher.required);

  return { gated, required };
});
