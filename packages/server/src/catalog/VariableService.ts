import { Access, Catalog, type Events, type HistoryVerbs, Ids } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import type { Forbidden } from "#access/AccessErrors.ts";
import {
  Authorizer,
  type Need,
  type ReadFailure,
  type RunFailure,
  type Seen,
  type Viewer,
} from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import {
  Conflict,
  NotFound,
  Invalid,
  type SecretDecryptError,
  type SecretNotFound,
  type StoreFailure,
} from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Builtins from "./BuiltinVariables.ts";
import * as Environment from "./Environment.ts";

export type Owner =
  | { readonly kind: "project"; readonly id: Ids.ProjectId }
  | { readonly kind: "unit"; readonly id: Ids.UnitId };

export type StoredEdit = Exclude<Catalog.VariableEdit, { readonly op: "generate" }>;

type Set = Extract<Catalog.VariableEdit, { readonly op: "set" }>;
type Remove = Extract<Catalog.VariableEdit, { readonly op: "remove" }>;

/** API callers pass `revision` for optimistic locking; internal callers may omit it to overwrite. */
type Edit =
  | Extract<Catalog.VariableEdit, { readonly op: "keep" }>
  | (Omit<Set, "revision"> & { readonly revision?: Set["revision"] })
  | (Omit<Remove, "revision"> & { readonly revision?: Remove["revision"] });

type EditGuard<E extends Edit> = (
  owner: Owner,
  edits: ReadonlyArray<E>,
) => Effect.Effect<void, Invalid | NotFound | SqlError.SqlError, ReadSql>;

interface Shape {
  /** Lists variables for `owner`; secret values are always returned as `null`. */
  readonly list: (
    principal: Principal,
    owner: Owner,
  ) => Effect.Effect<Seen<ReadonlyArray<Catalog.Variable>>, ReadFailure<Forbidden | NotFound>>;
  /** Lists a unit's own variables and the built-ins its next start supplies, from one snapshot. */
  readonly listUnit: (
    principal: Principal,
    unit: Ids.UnitId,
  ) => Effect.Effect<
    Seen<{
      readonly variables: ReadonlyArray<Catalog.Variable>;
      readonly builtins: ReadonlyArray<Catalog.BuiltinVariable>;
    }>,
    ReadFailure<Forbidden | NotFound>
  >;
  /**
   * Atomically applies all variable edits (sealing secrets into new `scv_` versions) after running
   * `guard`. Plain variables take `config.write` on `owner` and secrets `secret.write`: an edit
   * takes the right to what it replaces and to what it writes.
   */
  readonly edit: <E extends Edit>(
    principal: Principal,
    owner: Owner,
    edits: ReadonlyArray<E>,
    guard?: EditGuard<E>,
  ) => Effect.Effect<ReadonlyArray<Catalog.Variable>, RunFailure<NotFound | Invalid | Conflict>>;
  /**
   * Decrypts a secret for a caller with `secret.reveal` on `owner`. Commits the `secret.revealed`
   * history entry before decrypting so no reveal goes unrecorded.
   */
  readonly reveal: (
    principal: Principal,
    owner: Owner,
    key: string,
  ) => Effect.Effect<
    Catalog.RevealedSecret,
    RunFailure<NotFound> | SecretNotFound | SecretDecryptError | StoreFailure
  >;
}

export class Variables extends Context.Service<Variables, Shape>()("alloco/catalog/Variables") {}

const VariableRow = Schema.Struct({
  id: Ids.VariableId,
  key: Schema.String,
  kind: Catalog.VariableKind,
  value: Schema.NullOr(Schema.String),
  revision: Schema.Int,
  created_at: Schema.Int,
});
const OrgRow = Schema.Struct({ organisation_id: Ids.OrgId });
const SealedRow = Schema.Struct({ secret_version_id: Ids.SecretVersionId });
const SealedKeyRow = Schema.Struct({ key: Schema.String, ...SealedRow.fields });

const scopeOf = (owner: Owner): Access.TenantScope =>
  owner.kind === "project" ? Access.projectScope(owner.id) : Access.unitScope(owner.id);

const ownerColumn = (sql: Query, owner: Owner) =>
  owner.kind === "project" ? sql`project_id = ${owner.id}` : sql`unit_id = ${owner.id}`;

const selectVariables = (owner: Owner) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, key, kind, CASE WHEN kind = 'secret' THEN NULL ELSE value END AS value, revision,
        created_at
      FROM variable WHERE ${ownerColumn(sql, owner)} ORDER BY key
    `.pipe(
      Rows.all(VariableRow),
      Effect.map(
        Arr.map((row): Catalog.Variable => ({
          id: row.id,
          key: row.key,
          kind: row.kind,
          value: row.kind === "secret" ? null : row.value,
          revision: row.revision,
          createdAt: DateTime.makeUnsafe(row.created_at),
        })),
      ),
    ),
  );

const FixedRow = Schema.Struct({
  spec_json: Schema.fromJsonString(
    Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
});

/** The keys the unit's next start fixes over any variable. */
const fixedKeys = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT s.spec_json FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id
      WHERE u.id = ${unit}
    `.pipe(
      Rows.oneOption(FixedRow),
      Effect.map(
        (row) => new Set(Option.isNone(row) ? [] : Object.keys(row.value.spec_json.env ?? {})),
      ),
    ),
  );

/** Says which built-ins are overridden, never by what: a project's variables may not be the caller's to read. */
const selectBuiltins = Effect.fn("Variables.selectBuiltins")(function* (unit: Ids.UnitId) {
  const builtins = yield* Builtins.read(unit, "all");
  if (Option.isNone(builtins)) return [];
  const environment = yield* Environment.read(unit);
  const set = new Set(Arr.map(Environment.effective(environment), (entry) => entry.key));
  const fixed = yield* fixedKeys(unit);
  return Arr.map(Builtins.entriesOf(builtins.value), (builtin): Catalog.BuiltinVariable => ({
    ...builtin,
    overridden: set.has(builtin.key),
    fixed: fixed.has(builtin.key),
  }));
});

const organisationOf = (owner: Owner) =>
  ReadSql.use((sql) =>
    (owner.kind === "project"
      ? sql`SELECT organisation_id FROM project WHERE id = ${owner.id} AND deleted_at IS NULL`
      : sql`
          SELECT p.organisation_id FROM unit u
          JOIN project p ON p.id = u.project_id AND p.deleted_at IS NULL
          WHERE u.id = ${owner.id} AND u.deleted_at IS NULL
        `
    ).pipe(
      Rows.oneOr(OrgRow, () => NotFound.make({ resource: owner.id })),
      Effect.map((row) => row.organisation_id),
    ),
  );

const sealedVersion = (owner: Owner, key: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT secret_version_id FROM variable
      WHERE ${ownerColumn(sql, owner)} AND key = ${key} AND kind = 'secret'
        AND secret_version_id IS NOT NULL
    `.pipe(
      Rows.oneOr(SealedRow, () => NotFound.make({ resource: key })),
      Effect.map((row) => row.secret_version_id),
    ),
  );

const encodeRevealed = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ key: Schema.String })),
);

const recordReveal = Effect.fn("Variables.recordReveal")(function* (
  actor: PrincipalLoader.Actor,
  owner: Owner,
  key: string,
  now: number,
) {
  const sql = yield* WriteSql;
  const id = yield* Ids.make("aud");
  const detail = yield* Effect.orDie(encodeRevealed({ key }));
  const actorKey = PrincipalLoader.actorKey(actor);
  const verb: HistoryVerbs.Verb = "secret.revealed";
  yield* owner.kind === "project"
    ? sql`
        INSERT INTO history_entry
          (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json)
        SELECT ${id}, ${now}, p.organisation_id, p.id, NULL, ${actorKey}, ${verb}, ${detail}
        FROM project p WHERE p.id = ${owner.id}
      `
    : sql`
        INSERT INTO history_entry
          (id, at, organisation_id, project_id, unit_id, actor, verb, detail_json)
        SELECT ${id}, ${now}, p.organisation_id, u.project_id, u.id, ${actorKey}, ${verb},
          ${detail}
        FROM unit u JOIN project p ON p.id = u.project_id WHERE u.id = ${owner.id}
      `;
  const appended: Events.EventDraft = {
    type: "history.appended",
    at: DateTime.makeUnsafe(now),
    scope: scopeOf(owner),
    resourceId: id,
    revision: null,
    data: { entryId: id },
  };
  return appended;
});

const ownerOf = (scope: Access.TenantScope): Owner | undefined => {
  const place = Access.parseScope(scope);
  return place.kind === "project" || place.kind === "unit" ? place : undefined;
};

/**
 * What `edits` take: each its own kind's right, and the right to the kind it replaces. Someone who
 * may not read the owner's settings is told by their edits alone, never which stored keys are
 * secret. Edits that change nothing are edits of the settings.
 */
const needsOf = Effect.fn("Variables.needsOf")(function* (
  viewer: Viewer,
  owner: Owner,
  edits: ReadonlyArray<Edit>,
) {
  const targets = { scope: scopeOf(owner) };
  const reads = yield* viewer.decide({ action: "config.read", targets });
  const stored = reads.status === "allow" ? yield* selectVariables(owner) : [];
  const kinds = new Map(Arr.map(stored, (row) => [row.key, row.kind] as const));
  const touched = new Set(
    Arr.flatMap(edits, (edit): ReadonlyArray<Catalog.VariableKind> => {
      if (edit.op === "keep") return [];
      const held = kinds.get(edit.key);
      const replaced = held === undefined ? [] : [held];
      return edit.op === "set" ? [edit.kind, ...replaced] : replaced;
    }),
  );
  const plain: Need<"config.write" | "secret.write"> = { action: "config.write", targets };
  const secret: Need<"config.write" | "secret.write"> = { action: "secret.write", targets };
  if (!touched.has("secret")) return Arr.of(plain);
  return touched.has("value") ? Arr.make(plain, secret) : Arr.of(secret);
});

const basedOn = (edit: Edit) => (edit.op === "keep" ? undefined : edit.revision);

const checkKeys = Effect.fn("Variables.checkKeys")(function* (
  existing: ReadonlyMap<string, number>,
  edits: ReadonlyArray<Edit>,
) {
  const seen = new Set<string>();
  for (const edit of edits) {
    if (seen.has(edit.key)) {
      return yield* Invalid.make({
        code: "invalid_variable_edit",
        detail: `${edit.key}: ${"The key is edited twice."}`,
      });
    }
    seen.add(edit.key);
    const revision = existing.get(edit.key);
    const based = basedOn(edit);
    if (based !== undefined && based !== (revision ?? null)) {
      return yield* Conflict.make({
        code: "stale_revision",
        detail:
          revision === undefined
            ? `${edit.key} was removed since it was read.`
            : based === null
              ? `${edit.key} already exists at revision ${revision}. To replace it, send that revision.`
              : `${edit.key} changed since it was read.`,
      });
    }
    if (edit.op !== "set" && revision === undefined) {
      return yield* Invalid.make({
        code: "invalid_variable_edit",
        detail: `${edit.key}: ${"No such variable."}`,
      });
    }
  }
});

const make = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const readDb = yield* ReadDb;

  const setOne = Effect.fn("Variables.setOne")(function* (
    owner: Owner,
    org: Ids.OrgId,
    edit: Extract<Edit, { readonly op: "set" }>,
  ) {
    const sql = yield* WriteSql;
    const now = yield* Clock.currentTimeMillis;
    const sealed =
      edit.kind === "secret"
        ? yield* secrets.createVersion({
            scope: `org:${org}`,
            keyName: edit.key,
            plaintext: Redacted.make(edit.value),
          })
        : null;
    const plain = edit.kind === "value" ? edit.value : null;
    yield* sql`
      UPDATE variable SET kind = ${edit.kind}, value = ${plain}, secret_version_id = ${sealed},
        updated_at = ${now}
      WHERE ${ownerColumn(sql, owner)} AND key = ${edit.key}
    `;
    yield* sql`
      INSERT INTO variable
        (id, project_id, unit_id, key, kind, value, secret_version_id, created_at, updated_at)
      SELECT ${yield* Ids.make("var")}, ${owner.kind === "project" ? owner.id : null},
        ${owner.kind === "unit" ? owner.id : null}, ${edit.key}, ${edit.kind}, ${plain},
        ${sealed}, ${now}, ${now}
      WHERE NOT EXISTS (SELECT 1 FROM variable WHERE ${ownerColumn(sql, owner)} AND key = ${edit.key})
    `;
  });

  const applyEdits = Effect.fn("Variables.applyEdits")(function* (
    owner: Owner,
    edits: ReadonlyArray<Edit>,
  ) {
    const sql = yield* WriteSql;
    const org = yield* organisationOf(owner);
    const current = yield* selectVariables(owner);
    const existing = new Map(Arr.map(current, (row) => [row.key, row.revision] as const));
    yield* checkKeys(existing, edits);
    for (const edit of edits) {
      if (edit.op === "set") {
        yield* setOne(owner, org, edit);
      } else if (edit.op === "remove") {
        yield* sql`DELETE FROM variable WHERE ${ownerColumn(sql, owner)} AND key = ${edit.key}`;
      }
    }
  });

  /** Marks the secrets that output does not mask, which only their values tell. */
  const marked = Effect.fnUntraced(function* (
    owner: Owner,
    variables: ReadonlyArray<Catalog.Variable>,
  ) {
    const sealed = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT key, secret_version_id FROM variable
          WHERE ${ownerColumn(sql, owner)} AND secret_version_id IS NOT NULL
        `.pipe(Rows.all(SealedKeyRow)),
      ),
    );
    // The project's secrets are looked for in the server's output too, and share the same room.
    const shared =
      owner.kind === "unit" ? (yield* readDb.read(Environment.read(owner.id))).project : [];
    const valueOf = (version: Ids.SecretVersionId) =>
      Effect.map(Effect.option(secrets.decryptVersion(version)), Option.map(Redacted.value));
    const own = yield* Effect.forEach(
      sealed,
      (row) => Effect.map(valueOf(row.secret_version_id), (value) => [row.key, value] as const),
      { concurrency: 1 },
    );
    const others = yield* Effect.forEach(
      Environment.secretsOf(shared),
      ({ version }) => valueOf(version),
      { concurrency: 1 },
    );
    const gapOf = Masking.gapsIn(Arr.getSomes([...Arr.map(own, ([, value]) => value), ...others]));
    const gaps = new Map(Arr.map(own, ([key, value]) => [key, Option.map(value, gapOf)] as const));
    return Arr.map(variables, (variable): Catalog.Variable => {
      const gap = Option.flatten(Option.fromUndefinedOr(gaps.get(variable.key)));
      return variable.kind === "secret" && Option.isSome(gap) && gap.value !== undefined
        ? { ...variable, unmasked: gap.value }
        : variable;
    });
  });

  const readable = Effect.fn("Variables.readable")(function* (viewer: Viewer, owner: Owner) {
    yield* viewer.require("config.read", { scope: scopeOf(owner) });
    yield* organisationOf(owner);
    return yield* selectVariables(owner);
  });

  const list: Shape["list"] = Effect.fn("Variables.list")(function* (principal, owner) {
    const seen = yield* authorizer.read(principal, (viewer) => readable(viewer, owner));
    return { ...seen, value: yield* marked(owner, seen.value) };
  });

  const listUnit: Shape["listUnit"] = Effect.fn("Variables.listUnit")(function* (principal, unit) {
    const owner: Owner = { kind: "unit", id: unit };
    const seen = yield* authorizer.read(principal, (viewer) =>
      Effect.gen(function* () {
        const variables = yield* readable(viewer, owner);
        return { variables, builtins: yield* selectBuiltins(unit) };
      }),
    );
    const variables = yield* marked(owner, seen.value.variables);
    return { ...seen, value: { ...seen.value, variables } };
  });

  const edit: Shape["edit"] = Effect.fn("Variables.edit")(
    function* (principal, owner, edits, guard) {
      const edited = yield* authorizer.runNeeding(
        principal,
        (viewer) => needsOf(viewer, owner, edits),
        Effect.fn("Variables.editBody")(function* (proof) {
          const target = ownerOf(proof.targets.scope);
          if (target === undefined) {
            return yield* NotFound.make({ resource: proof.targets.scope });
          }
          if (guard !== undefined) yield* guard(target, edits);
          yield* applyEdits(target, edits);
          const now = yield* Clock.currentTimeMillis;
          const changes =
            target.kind === "project" &&
            Arr.some(edits, (edit) => edit.op !== "keep" && edit.key.startsWith("ALLOCO_"))
              ? yield* Environment.projectChanges(target.id, now)
              : [];
          return {
            result: yield* selectVariables(target),
            events: [
              resourceChanged({
                scope: scopeOf(target),
                resourceId: target.id,
                revision: null,
                kind: "variables",
                now,
              }),
              ...changes,
            ],
          };
        }),
      );
      return yield* marked(owner, edited);
    },
  );

  const reveal: Shape["reveal"] = Effect.fn("Variables.reveal")(function* (principal, owner, key) {
    const version = yield* authorizer.run(
      principal,
      "secret.reveal",
      { scope: scopeOf(owner) },
      Effect.fn("Variables.revealBody")(function* (proof) {
        const target = ownerOf(proof.targets.scope);
        if (target === undefined) {
          return yield* NotFound.make({ resource: proof.targets.scope });
        }
        yield* organisationOf(target);
        const sealed = yield* sealedVersion(target, key);
        const now = yield* Clock.currentTimeMillis;
        const appended = yield* recordReveal(proof.actor, target, key, now);
        return { result: sealed, events: [appended] };
      }),
    );
    const opened = yield* secrets.decryptVersion(version);
    const revealed: Catalog.RevealedSecret = { value: Redacted.value(opened) };
    return revealed;
  });

  return Variables.of({ list, listUnit, edit, reveal });
});

export const layer = Layer.effect(Variables, make);
