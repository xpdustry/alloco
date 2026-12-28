import { type Backups, CurrentPrincipal, type Ids, type Principal } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";

import { Authorizer, type Seen } from "#access/Authorizer.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { type Known, problems } from "./ProblemMap.ts";

export const accepted = (operationId: Ids.OperationId): Backups.OperationAccepted => ({
  operationId,
});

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

export const spread = <Args extends ReadonlyArray<unknown>, A extends object, E extends Known, R>(
  read: (principal: Principal, ...args: Args) => Effect.Effect<Seen<A>, E, R>,
  ...args: Args
) => Effect.map(call(read, ...args), ({ cursor, value }) => ({ cursor, ...value }));

export const value = <Args extends ReadonlyArray<unknown>, A, E extends Known, R>(
  read: (principal: Principal, ...args: Args) => Effect.Effect<Seen<A>, E, R>,
  ...args: Args
) => Effect.map(call(read, ...args), (seen) => seen.value);

const page = <
  Key extends string,
  Args extends ReadonlyArray<unknown>,
  Item,
  Before,
  E extends Known,
  R,
>(
  key: Key,
  read: (
    principal: Principal,
    ...args: Args
  ) => Effect.Effect<Seen<{ readonly items: Item; readonly nextBefore: Before }>, E, R>,
  ...args: Args
) =>
  Effect.map(call(read, ...args), ({ cursor, value: paged }) => ({
    cursor,
    ...Record.singleton(key, paged.items),
    nextBefore: paged.nextBefore,
  }));

/** Binds `Authorizer` and `ReadDb` once at router-group build time so handlers calling stateless modules need no per-request service lookup. */
export const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Authorizer, authorizer),
      Effect.provideService(ReadDb, readDb),
    );
  return {
    provide,
    call: <Args extends ReadonlyArray<unknown>, A, E extends Known, R>(
      run: (principal: Principal, ...args: Args) => Effect.Effect<A, E, R>,
      ...args: Args
    ) => provide(call(run, ...args)),
    snapshot: <Key extends string, Args extends ReadonlyArray<unknown>, A, E extends Known, R>(
      key: Key,
      read: (principal: Principal, ...args: Args) => Effect.Effect<Seen<A>, E, R>,
      ...args: Args
    ) => provide(snapshot(key, read, ...args)),
    spread: <Args extends ReadonlyArray<unknown>, A extends object, E extends Known, R>(
      read: (principal: Principal, ...args: Args) => Effect.Effect<Seen<A>, E, R>,
      ...args: Args
    ) => provide(spread(read, ...args)),
    value: <Args extends ReadonlyArray<unknown>, A, E extends Known, R>(
      read: (principal: Principal, ...args: Args) => Effect.Effect<Seen<A>, E, R>,
      ...args: Args
    ) => provide(value(read, ...args)),
    page: <
      Key extends string,
      Args extends ReadonlyArray<unknown>,
      Item,
      Before,
      E extends Known,
      R,
    >(
      key: Key,
      read: (
        principal: Principal,
        ...args: Args
      ) => Effect.Effect<Seen<{ readonly items: Item; readonly nextBefore: Before }>, E, R>,
      ...args: Args
    ) => provide(page(key, read, ...args)),
  };
});
