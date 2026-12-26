/**
 * Gates engine-dependent API routes so they return 503 while the engine is offline or still
 * recovering, before taking locks or journaling operations.
 * Enforces a strict check order: authentication (401), then route visibility and authorization
 * (404/403), and only then engine readiness (503) so unauthorized callers never learn engine state.
 */
import type { Access } from "@alloco/contract";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import type { Reference } from "#access/ResourceVisibility.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import { EngineRecovering } from "#units/UnitErrors.ts";

import { type Allowed, type Known, problems } from "./ProblemMap.ts";

type Checks<E> =
  | Arr.NonEmptyReadonlyArray<Access.Check>
  | Effect.Effect<Arr.NonEmptyReadonlyArray<Access.Check>, E>;

export const make = Effect.gen(function* () {
  const watcher = yield* EngineWatcher;
  const authorizer = yield* Authorizer;

  const engineFor = (whileRecovering: boolean) =>
    Effect.flatMap(
      watcher.status,
      (status): Effect.Effect<void, EngineOffline | EngineRecovering> => {
        if (status === "offline") {
          return Effect.fail(EngineOffline.make({ operation: "an operation", cause: status }));
        }
        return status === "ready" || whileRecovering
          ? Effect.void
          : Effect.fail(EngineRecovering.make({}));
      },
    );

  const admitted = <E extends Allowed>(
    principal: Principal,
    checks: Checks<E>,
    referenced: ReadonlyArray<Reference>,
  ) =>
    problems(
      Effect.isEffect(checks)
        ? Effect.flatMap(checks, (each) => authorizer.admits(principal, each, referenced))
        : authorizer.admits(principal, checks, referenced),
    );

  /**
   * Runs authorization and visibility checks first, then checks engine readiness, then invokes
   * `call`. With `whileRecovering`, `call` also runs while the engine records its volumes again.
   */
  const gated = <CE extends Allowed, A, E extends Known>(
    principal: Principal,
    checks: Checks<CE>,
    call: Effect.Effect<A, E>,
    referenced: ReadonlyArray<Reference> = [],
    whileRecovering = false,
  ) =>
    Effect.andThen(
      admitted(principal, checks, referenced),
      Effect.andThen(problems(engineFor(whileRecovering)), problems(call)),
    );

  /** Checks authorization and engine readiness without running an effect, for handlers that conditionally use the engine. */
  const required = (
    principal: Principal,
    checks: Arr.NonEmptyReadonlyArray<Access.Check>,
    referenced: ReadonlyArray<Reference> = [],
  ) => Effect.andThen(authorizer.admits(principal, checks, referenced), engineFor(false));

  return { gated, required, ready: engineFor(false) };
});
