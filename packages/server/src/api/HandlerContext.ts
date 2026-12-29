/** What every API handler needs: who asks, what it may name, and problems in place of errors. */
import { type Access, CurrentPrincipal, Errors, Ids, type Principal } from "@alloco/contract";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { HttpApiEndpoint } from "effect/http-api";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as AST from "effect/SchemaAST";

import { Authorizer, type Reference, type Seen } from "#access/Authorizer.ts";
import { EngineWatcher } from "#units/EngineWatcher.ts";
import { EngineRecovering } from "#units/UnitErrors.ts";

import { type Known, problems } from "./ProblemMap.ts";

const isId = Schema.is(Ids.AnyId);
const isNotFound = Schema.is(Errors.NotFound);

export const DEFAULT_PAGE_LIMIT = 50;

/**
 * Names what the caller asked for, the last ID of the route: a 404 that named another would tell
 * which of them exist. File paths are the caller's own.
 */
const concealed =
  (asked: object) =>
  <A, P extends { readonly _tag: string }, R>(
    effect: Effect.Effect<A, P, R>,
  ): Effect.Effect<A, P | Errors.NotFound, R> => {
    const id =
      Predicate.hasProperty(asked, "params") && Predicate.isObject(asked.params)
        ? Object.values(asked.params).at(-1)
        : undefined;
    return Effect.mapError(effect, (problem) =>
      typeof id === "string" && isNotFound(problem) && !problem.id.startsWith("/")
        ? Errors.NotFound.make({ id })
        : problem,
    );
  };

/** A handler run as the caller, answering its failures as HTTP problems. */
export const asCaller =
  <Asked extends object, A, E extends Known, R>(
    run: (principal: Principal, asked: Asked) => Effect.Effect<A, E, R>,
  ) =>
  (asked: Asked) =>
    Effect.flatMap(CurrentPrincipal, (principal) =>
      problems(run(principal, asked)).pipe(concealed(asked)),
    );

const PLACES: ReadonlySet<string> = new Set(["OrgId", "ProjectId", "UnitId"]);
const OWNED: ReadonlySet<string> = new Set([
  "BackupPolicyId",
  "BuildId",
  "IntegrationId",
  "PortId",
  "VolumeId",
]);

interface Named {
  readonly id: Ids.AnyId;
  readonly path: ReadonlyArray<PropertyKey>;
}

/** The IDs `value` holds, wherever its schema has one of `kinds`. */
const idsIn = (
  kinds: ReadonlySet<string>,
  ast: AST.AST,
  value: unknown,
  path: Named["path"] = [],
): ReadonlyArray<Named> => {
  if (AST.isUnion(ast)) return ast.types.flatMap((member) => idsIn(kinds, member, value, path));
  if (Predicate.isString(value)) {
    return isId(value) && kinds.has(AST.resolveIdentifier(ast) ?? "") ? [{ id: value, path }] : [];
  }
  if (AST.isArrays(ast) && Array.isArray(value)) {
    return ast.rest
      .slice(0, 1)
      .flatMap((item) => value.flatMap((one, at) => idsIn(kinds, item, one, [...path, at])));
  }
  if (!AST.isObjects(ast) || !Predicate.isObject(value)) return [];
  return ast.propertySignatures.flatMap(({ name, type }) =>
    Predicate.hasProperty(value, name) ? idsIn(kinds, type, value[name], [...path, name]) : [],
  );
};

/** What a refusal calls a wrong ID, by the field of the request that holds it. */
const CODES: Readonly<Record<string, Errors.ValidationCode>> = {
  argsFrom: "invalid_build_args",
  backupPolicyId: "invalid_backup_policy",
  destination: "invalid_backup_policy",
  dnsIntegrationId: "invalid_domain",
  integrationId: "invalid_build_source",
  mounts: "invalid_unit",
  portId: "invalid_domain",
  process: "invalid_unit",
  replacement: "invalid_backup_policy",
  routes: "invalid_domain",
  source: "invalid_build_source",
  volumeId: "invalid_volume",
};

/** What `by` reads of a decoded request. */
export interface Request {
  readonly endpoint: HttpApiEndpoint.Top;
  readonly params?: object;
  readonly query?: object;
  readonly payload?: unknown;
}

/**
 * Everything a change names that an organisation owns, the route's own first. A place in the body
 * is left to the action that lands there, as `startsAfter` may name a server only shared.
 */
const referencesOf = ({ endpoint, params, payload, query }: Request): ReadonlyArray<Reference> => {
  if (endpoint.method === "GET") return [];
  const bodies = [...endpoint.payload.values()].flatMap(({ schemas }) => schemas);
  const held = (kinds: ReadonlySet<string>, schema: Schema.Top | undefined, value: unknown) =>
    schema === undefined ? [] : idsIn(kinds, schema.ast, value);
  return [
    ...held(OWNED.union(PLACES), endpoint.params, params).map(({ id }) => ({ id })),
    ...[
      ...held(OWNED, endpoint.query, query),
      ...bodies.flatMap((body) => held(OWNED, body, payload)),
    ].map(({ id, path }) => {
      const code = CODES[String(path[0])];
      return { id, field: code && { code, pointer: `/${path.map(String).join("/")}` } };
    }),
  ];
};

/**
 * `asCaller`, once the caller sees all that a change names: one it does not see is refused as one
 * that does not exist, wherever the request's schemas have an ID. No handler lists them.
 */
export const by = <Asked extends Request, A, E extends Known, R>(
  run: (principal: Principal, asked: Asked) => Effect.Effect<A, E, R>,
) =>
  asCaller((principal: Principal, asked: Asked) =>
    Effect.flatMap(Authorizer, (authorizer) =>
      Effect.andThen(
        authorizer.admits(principal, [], referencesOf(asked)),
        Effect.suspend(() => run(principal, asked)),
      ),
    ),
  );

export const valueOf = <A, E, R>(read: Effect.Effect<Seen<A>, E, R>) =>
  Effect.map(read, ({ value }) => value);

/** `{ cursor, [key]: value }`, as most reads answer. */
export const as =
  <Key extends string>(key: Key) =>
  <A, E, R>(read: Effect.Effect<Seen<A>, E, R>) =>
    Effect.map(read, ({ cursor, value }) => ({ cursor, ...Record.singleton(key, value) }));

/** The value's own fields beside the cursor. */
export const flat = <A extends object, E, R>(read: Effect.Effect<Seen<A>, E, R>) =>
  Effect.map(read, ({ cursor, value }) => ({ cursor, ...value }));

export const pageAs =
  <Key extends string>(key: Key) =>
  <A, B, E, R>(read: Effect.Effect<Seen<{ readonly items: A; readonly nextBefore: B }>, E, R>) =>
    Effect.map(read, ({ cursor, value: { items, nextBefore } }) => ({
      cursor,
      nextBefore,
      ...Record.singleton(key, items),
    }));

export const accepted = <Id, E, R>(run: Effect.Effect<Id, E, R>) =>
  Effect.map(run, (operationId) => ({ operationId }));

/**
 * Refuses what needs the engine while it is offline or recovers, before a lock is taken or an
 * operation journaled. The caller is weighed first, so whoever may not ask learns nothing of it.
 */
export const engineGate = Effect.gen(function* () {
  const watcher = yield* EngineWatcher;
  const authorizer = yield* Authorizer;
  const up = (whileRecovering: boolean) =>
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
  const admits = (
    principal: Principal,
    checks: Arr.NonEmptyReadonlyArray<Access.Check>,
    { whileRecovering = false } = {},
  ) => Effect.andThen(authorizer.admits(principal, checks), up(whileRecovering));
  return { ready: up(false), admits };
});
