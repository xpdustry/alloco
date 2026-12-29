import { Access, Catalog, Ids } from "@alloco/contract";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { Authorizer, type Need, type Viewer } from "#access/Authorizer.ts";
import { actorKey, type Principal } from "#access/PrincipalLoader.ts";
import * as Writes from "#access/Writes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict, Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Builtins from "./BuiltinVariables.ts";
import * as Environment from "./Environment.ts";

export type Owner =
  | { readonly kind: "project"; readonly id: Ids.ProjectId }
  | { readonly kind: "unit"; readonly id: Ids.UnitId };

export type StoredEdit = Exclude<Catalog.VariableEdit, { readonly op: "generate" }>;

type EditTo<Op> = Extract<Catalog.VariableEdit, { readonly op: Op }>;
/** An edit that may leave out the revision it was made against, to overwrite what is there. */
type Unbased<E extends { readonly revision: unknown }> = Omit<E, "revision"> &
  Partial<Pick<E, "revision">>;
type Edit = EditTo<"keep"> | Unbased<EditTo<"set">> | Unbased<EditTo<"remove">>;

type EditGuard<E extends Edit> = (
  owner: Owner,
  edits: ReadonlyArray<E>,
) => Effect.Effect<void, Invalid | NotFound | SqlError.SqlError, ReadSql>;

/** A variable as its row keeps it: a secret by its sealed version. */
export const StoredVariable = Schema.Union([
  Schema.Struct({ key: Schema.String, kind: Schema.Literal("value"), value: Schema.String }),
  Schema.Struct({
    key: Schema.String,
    kind: Schema.Literal("secret"),
    secretVersionId: Ids.SecretVersionId,
  }),
]);
export type StoredVariable = typeof StoredVariable.Type;

export const seal = (
  secrets: Secrets["Service"],
  org: Ids.OrgId,
  { key, kind, value }: Pick<EditTo<"set">, "key" | "kind" | "value">,
) =>
  kind === "value"
    ? Effect.succeed<StoredVariable>({ key, kind, value })
    : secrets
        .createVersion({ scope: `org:${org}`, keyName: key, plaintext: Redacted.make(value) })
        .pipe(Effect.map((secretVersionId): StoredVariable => ({ key, kind, secretVersionId })));

/** Writes a new variable of `owner`, or replaces the one that has its key. */
export const writeVariable = Effect.fn("Variables.write")(function* (
  owner: Owner,
  variable: StoredVariable,
) {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const id = yield* Ids.make("var");
  const { key, kind } = variable;
  // A trigger gives the row its revision.
  yield* sql`
    INSERT INTO variable
      (id, project_id, unit_id, key, kind, value, secret_version_id, created_at, updated_at)
    VALUES (${id}, ${owner.kind === "project" ? owner.id : null},
      ${owner.kind === "unit" ? owner.id : null}, ${key}, ${kind},
      ${variable.kind === "value" ? variable.value : null},
      ${variable.kind === "secret" ? variable.secretVersionId : null}, ${now}, ${now})
    ON CONFLICT DO UPDATE SET kind = excluded.kind, value = excluded.value,
      secret_version_id = excluded.secret_version_id, updated_at = excluded.updated_at
  `;
});

const scopeOf = (owner: Owner): Access.TenantScope =>
  owner.kind === "project" ? Access.projectScope(owner.id) : Access.unitScope(owner.id);

const ownedBy = (sql: Query, owner: Owner) =>
  owner.kind === "project" ? sql`project_id = ${owner.id}` : sql`unit_id = ${owner.id}`;

const VariableRow = Schema.Struct({
  ...Catalog.Variable.fields,
  // The API's schema takes escapes off what it reads: a stored value has none left to take.
  value: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtcFromMillis,
});

/** The variables of `owner`: a secret's column holds no value to leak. */
const selectVariables = (owner: Owner) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, key, kind, CASE kind WHEN 'value' THEN value END AS value, revision,
        created_at AS createdAt
      FROM variable WHERE ${ownedBy(sql, owner)} ORDER BY key
    `.pipe(Rows.all(VariableRow)),
  );

const PlaceRow = Schema.Struct({ org: Ids.OrgId, project: Ids.ProjectId });

const placeOf = (owner: Owner) =>
  ReadSql.use((sql) =>
    sql`
      SELECT p.organisation_id AS org, p.id AS project FROM project p
      WHERE p.deleted_at IS NULL AND p.id = ${
        owner.kind === "project"
          ? owner.id
          : sql`(SELECT project_id FROM unit WHERE id = ${owner.id} AND deleted_at IS NULL)`
      }
    `.pipe(Rows.oneOr(PlaceRow, () => NotFound.make({ resource: owner.id }))),
  );

const SealedRow = Schema.Struct({ key: Schema.String, version: Ids.SecretVersionId });

const selectSealed = (owner: Owner) =>
  ReadSql.use((sql) =>
    sql`
      SELECT key, secret_version_id AS version FROM variable
      WHERE ${ownedBy(sql, owner)} AND kind = 'secret'
    `.pipe(Rows.all(SealedRow)),
  );

const FixedRow = Schema.Struct({ key: Schema.String });

/** The built-ins `unit`'s next start supplies, and whether something it sets wins over each. */
const selectBuiltins = Effect.fn("Variables.selectBuiltins")(function* (unit: Ids.UnitId) {
  const sql = yield* ReadSql;
  const builtins = yield* Builtins.read(unit, "all");
  if (Option.isNone(builtins)) return [];
  const { own, project } = yield* Environment.read(unit);
  const fixed = yield* sql`
    SELECT env.key FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id,
      json_each(s.spec_json, '$.env') env
    WHERE u.id = ${unit}
  `.pipe(Rows.all(FixedRow));
  // Never by what: a project's variables may not be the caller's to read.
  return Builtins.entriesOf(builtins.value).map((builtin): Catalog.BuiltinVariable => ({
    ...builtin,
    overridden: [...own, ...project].some(({ key }) => key === builtin.key),
    fixed: fixed.some(({ key }) => key === builtin.key),
  }));
});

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
  const isReader = yield* viewer.allows("config.read", targets);
  const stored = isReader ? yield* selectVariables(owner) : [];
  const touched = edits.flatMap((edit) => {
    if (edit.op === "keep") return [];
    const replaced = stored.filter(({ key }) => key === edit.key).map(({ kind }) => kind);
    return edit.op === "set" ? [edit.kind, ...replaced] : replaced;
  });
  const plain: Need<"config.write" | "secret.write"> = { action: "config.write", targets };
  const secret: Need<"config.write" | "secret.write"> = { action: "secret.write", targets };
  if (!touched.includes("secret")) return Arr.of(plain);
  return touched.includes("value") ? Arr.make(plain, secret) : Arr.of(secret);
});

const badEdit = (key: string, why: string) =>
  Invalid.make({ code: "invalid_variable_edit", detail: `${key}: ${why}` });

const checkEdits = Effect.fn("Variables.checkEdits")(function* (
  current: ReadonlyArray<Catalog.Variable>,
  edits: ReadonlyArray<Edit>,
) {
  for (const [index, edit] of edits.entries()) {
    const { key } = edit;
    if (edits.findIndex((other) => other.key === key) !== index) {
      return yield* badEdit(key, "The key is edited twice.");
    }
    const revision = current.find((variable) => variable.key === key)?.revision;
    const based = edit.op === "keep" ? undefined : edit.revision;
    if (based !== undefined && based !== (revision ?? null)) {
      const now =
        revision === undefined
          ? "was removed since it was read."
          : based === null
            ? `already exists at revision ${revision}. To replace it, send that revision.`
            : "changed since it was read.";
      return yield* Conflict.make({ code: "stale_revision", detail: `${key} ${now}` });
    }
    if (edit.op !== "set" && revision === undefined) {
      return yield* badEdit(key, "No such variable.");
    }
  }
});

export const Variables = Effect.gen(function* () {
  const authorizer = yield* Authorizer;
  const secrets = yield* Secrets;
  const readDb = yield* ReadDb;

  /** Marks the secrets that output does not mask, which only their values tell. */
  const marked = Effect.fn("Variables.marked")(function* (
    owner: Owner,
    variables: ReadonlyArray<Catalog.Variable>,
  ) {
    // The project's secrets are looked for in the server's output too, and share the same room.
    const { own, shared } = yield* readDb.read(
      Effect.all(
        {
          own: selectSealed(owner),
          shared:
            owner.kind === "unit"
              ? Effect.map(Environment.read(owner.id), ({ project }) =>
                  Environment.secretsOf(project),
                )
              : Effect.succeed([]),
        },
        { concurrency: 1 },
      ),
    );
    const opened = yield* Effect.forEach(
      [...own, ...shared],
      ({ version }) =>
        Effect.map(Effect.option(secrets.decryptVersion(version)), Option.map(Redacted.value)),
      { concurrency: 1 },
    );
    const gapOf = Masking.gapsIn(Arr.getSomes(opened));
    const gaps = new Map(
      own.map(({ key }, index) => {
        const value = Option.flatten(Arr.get(opened, index));
        return [key, Option.isSome(value) ? gapOf(value.value) : undefined] as const;
      }),
    );
    return variables.map((variable): Catalog.Variable => {
      const unmasked = gaps.get(variable.key);
      return unmasked === undefined ? variable : { ...variable, unmasked };
    });
  });

  const readable = (viewer: Viewer, owner: Owner) =>
    viewer
      .require("config.read", { scope: scopeOf(owner) })
      .pipe(Effect.andThen(placeOf(owner)), Effect.andThen(selectVariables(owner)));

  /** The variables of `owner`, never the value of a secret. */
  const list = Effect.fn("Variables.list")(function* (principal: Principal, owner: Owner) {
    const seen = yield* authorizer.read(principal, (viewer) => readable(viewer, owner));
    return { ...seen, value: yield* marked(owner, seen.value) };
  });

  /** A server's own variables, and the built-ins its next start supplies. */
  const listUnit = Effect.fn("Variables.listUnit")(function* (
    principal: Principal,
    unit: Ids.UnitId,
  ) {
    const owner: Owner = { kind: "unit", id: unit };
    const { cursor, value } = yield* authorizer.read(principal, (viewer) =>
      Effect.all(
        { variables: readable(viewer, owner), builtins: selectBuiltins(unit) },
        { concurrency: 1 },
      ),
    );
    const variables = yield* marked(owner, value.variables);
    return { cursor, value: { ...value, variables } };
  });

  /** Applies every edit or none, once `guard` lets them. */
  const edit = Effect.fn("Variables.edit")(function* <E extends Edit>(
    principal: Principal,
    owner: Owner,
    edits: ReadonlyArray<E>,
    guard: EditGuard<E> = () => Effect.void,
  ) {
    const edited = yield* authorizer.runNeeding(
      principal,
      (viewer) => needsOf(viewer, owner, edits),
      Effect.fn("Variables.applyEdits")(function* () {
        const sql = yield* WriteSql;
        yield* guard(owner, edits);
        const { org } = yield* placeOf(owner);
        const current = yield* selectVariables(owner);
        yield* checkEdits(current, edits);
        for (const change of edits) {
          if (change.op === "set") {
            const sealed = yield* seal(secrets, org, change);
            yield* writeVariable(owner, sealed);
          } else if (change.op === "remove") {
            yield* sql`
              DELETE FROM variable WHERE ${ownedBy(sql, owner)} AND key = ${change.key}`;
          }
        }
        const changed = yield* Writes.changed("variables", scopeOf(owner), owner.id);
        const overrides = edits.some(({ key, op }) => op !== "keep" && key.startsWith("ALLOCO_"));
        const servers =
          owner.kind === "project" && overrides ? yield* Environment.projectChanges(owner.id) : [];
        return { result: yield* selectVariables(owner), events: [changed, ...servers] };
      }),
    );
    return yield* marked(owner, edited);
  });

  /** Opens a secret once the entry telling who revealed it is committed. */
  const reveal = Effect.fn("Variables.reveal")(function* (
    principal: Principal,
    owner: Owner,
    key: string,
  ) {
    const scope = scopeOf(owner);
    const version = yield* authorizer.run(
      principal,
      "secret.reveal",
      { scope },
      Effect.fn("Variables.recordReveal")(function* ({ actor }) {
        const { org, project } = yield* placeOf(owner);
        const sealed = yield* selectSealed(owner);
        const secret = sealed.find((each) => each.key === key);
        if (secret === undefined) return yield* NotFound.make({ resource: key });
        const filed = yield* Writes.file({
          actor: actorKey(actor),
          home: org,
          project,
          ...(owner.kind === "unit" ? { unit: owner.id } : {}),
          verb: "secret.revealed",
          detail: { key },
          scope,
        });
        return { result: secret.version, events: [filed] };
      }),
    );
    const opened = yield* secrets.decryptVersion(version);
    const revealed: Catalog.RevealedSecret = { value: Redacted.value(opened) };
    return revealed;
  });

  return { list, listUnit, edit, reveal };
});
