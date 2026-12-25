import { CurrentPrincipal, type Principal } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";

import type { Seen } from "#access/Authorizer.ts";

import { type Known, problems } from "./ProblemMap.ts";

export const asCaller = <A, E, R>(call: (principal: Principal) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentPrincipal, call);

/** Run a domain operation as the authenticated caller, translating its failures to HTTP problems. */
export const call = <Args extends ReadonlyArray<unknown>, A, E extends Known, R>(
  run: (principal: Principal, ...args: Args) => Effect.Effect<A, E, R>,
  ...args: Args
) => asCaller((principal) => problems(run(principal, ...args)));

export const snapshot = <
  Key extends string,
  Args extends ReadonlyArray<unknown>,
  A,
  E extends Known,
  R,
>(
  key: Key,
  read: (principal: Principal, ...args: Args) => Effect.Effect<Seen<A>, E, R>,
  ...args: Args
) =>
  Effect.map(call(read, ...args), ({ cursor, value }) => ({
    cursor,
    ...Record.singleton(key, value),
  }));
