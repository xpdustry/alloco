/** What a server may be set to: its process, its recipe and the values of its variables. */
import {
  Catalog,
  FileMode,
  Ids,
  RecipeFormat,
  RecipeVariables,
  Runtime,
  TemplateSyntax,
} from "@alloco/contract";
import type { Recipe, Volume as RecipeVolume } from "@alloco/contract/recipe-format";
import { NodeArchitecture } from "@alloco/runtime/host/Architecture.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { imageTag } from "#builds/BuildKit.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import { seal, type StoredEdit } from "#catalog/Variables.ts";
import { madeUpSecret } from "#recipes/format/Generated.ts";
import { readinessOfRecipe } from "#recipes/format/RecipeReadiness.ts";
import { recipeAt } from "#recipes/RecipeRevisions.ts";
import * as RecipeCompile from "#recipes/StepCompiler.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { Secrets } from "#store/Secrets.ts";
import { Invalid } from "#store/StoreErrors.ts";

const MiB = 1024 * 1024;
const DEFAULT_TMPFS_MIB = 64;

export const invalid = (detail: string) => Invalid.make({ code: "invalid_unit", detail });

/** A process as asked for. Without a `user`, the pin step takes the image's `USER`. */
export const AskedSpec = Schema.Struct({
  ...Struct.omit(UnitSpec.fields, ["userFromImage"]),
  user: Schema.optionalKey(UnitSpec.fields.user),
});
export type AskedSpec = typeof AskedSpec.Type;

interface PlainVariable {
  readonly key: string;
  readonly secret: boolean;
  readonly value: string;
}

export interface RecipeFiles {
  readonly managedFiles: ReadonlyArray<{
    readonly target: string;
    readonly content: string;
    readonly executable: boolean;
  }>;
  readonly keyPatches: ReadonlyArray<{
    readonly target: string;
    readonly format: Runtime.PatchFormat;
    readonly entries: ReadonlyArray<{
      readonly key: string;
      readonly value: Runtime.PatchScalar;
    }>;
  }>;
  /** The targets of an earlier revision that this one no longer declares. */
  readonly removed: ReadonlyArray<string>;
}

/**
 * Refuses a recipe that makes another kind of server, or does not run on this node. A new server
 * can take the recipe's kind; one moving to a revision keeps its own.
 */
export const refuseRecipeMisfit = Effect.fn("UnitSpecs.refuseRecipeMisfit")(function* (
  recipe: Recipe,
  kind: Catalog.UnitKind,
  moving: boolean,
) {
  if (recipe.kind !== kind) {
    const named = (of: Catalog.UnitKind) => (of === "app" ? "an app" : "a game");
    const advice = moving ? "a server keeps its kind" : `use kind ${recipe.kind}`;
    return yield* invalid(
      `${recipe.name} makes ${named(recipe.kind)}, not ${named(kind)}: ${advice}.`,
    );
  }
  const architecture = yield* NodeArchitecture;
  const problem = RecipeFormat.architectureProblem(recipe, architecture);
  if (problem !== undefined) return yield* invalid(problem);
});

export const specOfRecipe = (recipe: Recipe): UnitSpec => ({
  ...Struct.pick(recipe.runtime, [
    "image",
    "user",
    "entrypoint",
    "cmd",
    "workingDir",
    "console",
    "stopGraceSeconds",
    "stopSignal",
    "env",
  ]),
  ...(recipe.runtime.ipv4Only === true ? { ipv4Only: true } : {}),
  ...(recipe.tmpfs.length === 0 ? {} : { tmpfs: RecipeCompile.tmpfsOf(recipe.tmpfs) }),
  ...readinessOfRecipe(recipe),
});

export const limitsOfRecipe = ({ limits }: Recipe): Catalog.UnitLimits => ({
  ...Struct.pick(limits, ["cpuMillis", "memoryMiB"]),
  pidsLimit: Math.min(limits.pidsLimit, Catalog.LIMIT_BOUNDS.pidsLimit.max),
});

export const askedSpec = (process: Catalog.ProcessInput): AskedSpec => {
  const { user, entrypoint, cmd, workingDir, console, stopGraceSeconds, shmSizeBytes } = process;
  const { buildId = null, image = "", tmpfs = [], capAdd = [], readiness = null } = process;
  return {
    image: buildId === null ? image : imageTag(buildId),
    ...(user === undefined || user === null ? {} : { user }),
    ...(entrypoint === undefined || entrypoint === null ? {} : { entrypoint }),
    ...(cmd === undefined || cmd === null ? {} : { cmd }),
    ...(workingDir === undefined || workingDir === null ? {} : { workingDir }),
    ...(console === undefined ? {} : { console }),
    ...(stopGraceSeconds === undefined || stopGraceSeconds === null ? {} : { stopGraceSeconds }),
    ...(shmSizeBytes === undefined || shmSizeBytes === null ? {} : { shmSizeBytes }),
    ...(tmpfs.length === 0
      ? {}
      : {
          tmpfs: Arr.map(tmpfs, ({ path, sizeMiB = DEFAULT_TMPFS_MIB, mode: octal }) => {
            const mode = octal === undefined ? undefined : FileMode.parseTmpfsOctal(octal);
            return { path, sizeBytes: sizeMiB * MiB, ...(mode === undefined ? {} : { mode }) };
          }),
        }),
    // In their one order, so that a reordered list is the same process.
    ...(capAdd.length === 0
      ? {}
      : { capAdd: Arr.filter(Catalog.UNIT_CAPABILITIES, (each) => capAdd.includes(each)) }),
    // `running` is what a spec without one means.
    ...(readiness === null || readiness.type === "running" ? {} : { readiness }),
  };
};

/** Image IDs and build tags: only a `buildId` names those, so that its project is checked. */
const NODE_LOCAL_IMAGE = /^(?:sha256:|alloco\.local\/|[0-9a-f]+$)/u;

const decodeAsked = Schema.decodeUnknownEffect(AskedSpec);

export const specOfProcess = Effect.fn("UnitSpecs.specOfProcess")(function* (
  project: Ids.ProjectId,
  process: Catalog.ProcessInput,
) {
  const { buildId = null, image, tmpfs = [] } = process;
  if (buildId !== null) {
    yield* BuildRows.deployable(project, buildId).pipe(
      Effect.catchTags({ BuildNotDeployable: ({ detail }) => Effect.fail(invalid(detail)) }),
    );
  } else if (image === undefined || NODE_LOCAL_IMAGE.test(image)) {
    return yield* invalid(
      "Name a registry image, or deploy a build by its buildId: an image id or alloco.local/ is not one.",
    );
  }
  const paths = Arr.map(tmpfs, ({ path }) => path);
  for (const [index, { path, mode }] of tmpfs.entries()) {
    if (paths.indexOf(path) !== index) return yield* invalid(`tmpfs path ${path} is listed twice.`);
    if (mode !== undefined && FileMode.parseTmpfsOctal(mode) === undefined) {
      return yield* invalid(`tmpfs mode ${mode} is not a valid 4-digit octal mode.`);
    }
  }
  return yield* decodeAsked(askedSpec(process)).pipe(
    Effect.mapError((issue) => invalid(`The process cannot start: ${issue.message}.`)),
  );
});

/** `/dev/shm` counts as the server's memory: one past the limit kills it instead of filling up. */
export const fitsMemory = (
  spec: { readonly shmSizeBytes?: number | undefined } | null | undefined,
  { memoryMiB }: Catalog.UnitLimits,
) => {
  const shmMiB = Math.ceil((spec?.shmSizeBytes ?? 0) / MiB);
  return shmMiB <= memoryMiB
    ? Effect.void
    : Effect.fail(
        invalid(
          `/dev/shm (${shmMiB} MiB) is larger than the memory limit (${memoryMiB} MiB): shrink it or raise the limit.`,
        ),
      );
};

export const sealAll = Effect.fn("UnitSpecs.sealAll")(function* (
  secrets: Secrets["Service"],
  org: Ids.OrgId,
  variables: ReadonlyArray<PlainVariable>,
) {
  const keys = Arr.map(variables, ({ key }) => key);
  const twice = keys.find((key, index) => keys.indexOf(key) !== index);
  if (twice !== undefined) return yield* invalid(`${twice} is set twice.`);
  return yield* Effect.forEach(
    variables,
    ({ key, secret, value }) =>
      seal(secrets, org, { key, kind: secret ? "secret" : "value", value }),
    { concurrency: 1 },
  );
});

/** A variable's value; a stored secret is not opened to judge it. */
interface Held {
  readonly secret: boolean;
  readonly value?: string;
}

const heldAfter = (
  stored: ReadonlyArray<Environment.Entry>,
  edits: ReadonlyArray<StoredEdit> = [],
) => {
  const held = new Map<string, Held>(
    Arr.map(stored, ({ key, value }) => [
      key,
      value.kind === "value" ? { secret: false, value: value.value } : { secret: true },
    ]),
  );
  for (const edit of edits) {
    if (edit.op === "remove") held.delete(edit.key);
    if (edit.op === "set")
      held.set(edit.key, { secret: edit.kind === "secret", value: edit.value });
  }
  return held;
};

const heldProblem = (key: string, declared: Recipe["variables"][string], held?: Held) => {
  if (held?.secret === false && declared.secret) return `${key} must be stored as a secret`;
  if (held?.secret === true) {
    if (declared.type !== "string") {
      return `${key} is a ${declared.type} of the recipe: set it as a plain value`;
    }
    if (held.value === undefined) return undefined;
  }
  return RecipeVariables.valueProblem(key, declared, held?.value ?? declared.default ?? "");
};

interface Edits {
  readonly own?: ReadonlyArray<StoredEdit>;
  readonly project?: ReadonlyArray<StoredEdit>;
}

/**
 * The first variable of `recipe` whose value does not fit it: the unit's own over its project's,
 * else the recipe's default. With `edits`, judges only what they change, as it would be then.
 */
const misfitOf = Effect.fn("UnitSpecs.misfitOf")(function* (
  unit: Ids.UnitId,
  recipe: Recipe,
  edits?: Edits,
) {
  const environment = yield* Environment.read(unit);
  const own = heldAfter(environment.own, edits?.own);
  const project = heldAfter(environment.project, edits?.project);
  const edited = new Set(
    Arr.map([...(edits?.own ?? []), ...(edits?.project ?? [])], ({ key }) => key),
  );
  for (const [key, declared] of Record.toEntries(recipe.variables)) {
    const hidden = edits?.project !== undefined && own.has(key);
    if (edits !== undefined && (!edited.has(key) || hidden)) continue;
    const problem = heldProblem(key, declared, own.get(key) ?? project.get(key));
    if (problem === undefined) continue;
    const inherited = !own.has(key) && project.has(key);
    return `${problem}${inherited && edits?.project === undefined ? " (the project's value)" : ""}.`;
  }
  return null;
});

/** Refuses a unit whose variables do not fit `recipe` as they are saved. */
export const refuseMisfit = Effect.fn("UnitSpecs.refuseMisfit")(function* (
  unit: Ids.UnitId,
  recipe: Recipe,
  advice = "",
) {
  const misfit = yield* misfitOf(unit, recipe);
  if (misfit !== null) return yield* invalid(`${misfit}${advice}`);
});

/**
 * Refuses a new server that keeps private a port whose host number its recipe writes into a file:
 * it would install, then never start.
 */
export const refuseUnpublishedPorts = Effect.fn("UnitSpecs.refuseUnpublishedPorts")(function* (
  unit: Ids.UnitId,
  recipe: Recipe,
) {
  const values = Arr.flatMap(recipe.keyPatches, ({ entries }) =>
    Arr.map(entries, ({ value }) => String(value)),
  );
  const templates = [...Arr.map(recipe.managedFiles, ({ content }) => content), ...values];
  const written = new Set(
    Arr.flatMap(templates, (text) => Result.getOrElse(TemplateSyntax.namesOf(text), () => [])),
  );
  const { own, project } = yield* Environment.read(unit);
  for (const { key } of [...own, ...project]) written.delete(key);
  const published = yield* Builtins.unitPorts(unit);
  const ports = Builtins.namedPorts(recipe.ports, published);
  for (const { name, containerPort, protocol, hostPort } of ports) {
    const builtin = TemplateSyntax.portBuiltin(name);
    if (hostPort !== null || !written.has(builtin)) continue;
    return yield* invalid(
      `${recipe.name} writes {{${builtin}}} into its files. Publish its port ${name} (${containerPort}/${protocol}).`,
    );
  }
});

/** Refuses edits that leave a variable the unit's recipe declares the wrong kind or type. */
export const checkRecipeEdits = Effect.fn("UnitSpecs.checkRecipeEdits")(function* (
  unit: Ids.UnitId,
  own: ReadonlyArray<StoredEdit>,
) {
  const { from } = yield* recordedProcess(unit);
  if (from === null) return;
  const recipe = yield* recipeOf(from);
  const misfit = yield* misfitOf(unit, recipe, { own });
  if (misfit !== null) return yield* invalid(misfit);
});

const RecipeUnitRow = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  revision: Ids.RecipeRevisionId,
});

/** Refuses project edits that leave a recipe server inheriting a value it cannot take. */
export const checkProjectEdits = Effect.fn("UnitSpecs.checkProjectEdits")(function* (
  id: Ids.ProjectId,
  project: ReadonlyArray<StoredEdit>,
) {
  const sql = yield* ReadSql;
  const units = yield* sql`
    SELECT u.id, u.name, s.recipe_revision_id AS revision FROM unit u
    JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.project_id = ${id} AND u.deleted_at IS NULL AND s.recipe_revision_id IS NOT NULL
    ORDER BY u.name, u.id
  `.pipe(Rows.all(RecipeUnitRow));
  for (const unit of units) {
    // A revision this parser no longer reads runs no recipe step, so it cannot block the project.
    const recipe = yield* recipeAt(unit.revision).pipe(
      Effect.catchTags({ RecipeInvalid: () => Effect.succeed(null) }),
    );
    const misfit = recipe === null ? null : yield* misfitOf(unit.id, recipe, { project });
    if (misfit !== null) {
      return yield* Invalid.make({
        code: "invalid_variable_edit",
        detail: `For server "${unit.name}": ${misfit}`,
      });
    }
  }
});

/** The length the unit's recipe gives a secret it makes up itself, if it has one named `key`. */
export const generatedLength = Effect.fn("UnitSpecs.generatedLength")(function* (
  unit: Ids.UnitId,
  key: string,
) {
  const { from } = yield* recordedProcess(unit);
  return from === null ? undefined : (yield* recipeOf(from)).variables[key]?.generate?.length;
});

/** An empty value for a secret the recipe makes up is left to the recipe. */
export const leftToRecipe = (recipe: Recipe | undefined, key: string, value: string | null) =>
  value === "" &&
  recipe !== undefined &&
  RecipeFormat.variableOf(recipe, key)?.generate !== undefined;

const KeyRow = Schema.Struct({ key: Schema.String });

/**
 * What `recipe` gives each variable that is not in `set`: its default, or a secret made up now. A
 * secret the project already sets is not made up: its servers agree on that one, such as a proxy's
 * forwarding secret.
 */
export const defaultsOf = Effect.fn("UnitSpecs.defaultsOf")(function* (
  recipe: Recipe | undefined,
  project: Ids.ProjectId,
  set: ReadonlyArray<string>,
  hidesDefaults: boolean,
) {
  const sql = yield* ReadSql;
  const rows = yield* sql`SELECT key FROM variable WHERE project_id = ${project}`.pipe(
    Rows.all(KeyRow),
  );
  const shared = new Set(Arr.map(rows, ({ key }) => key));
  const defaults: Array<PlainVariable> = [];
  for (const [key, { generate, default: value, secret }] of Record.toEntries(
    recipe?.variables ?? {},
  )) {
    if (set.includes(key)) continue;
    if (shared.has(key) && (hidesDefaults || generate !== undefined)) continue;
    if (generate !== undefined) {
      const madeUp = yield* Effect.sync(() => madeUpSecret(generate.length));
      defaults.push({ key, value: madeUp, secret: true });
    } else if (value !== undefined) defaults.push({ key, value, secret });
  }
  return defaults;
});

/** The variables of a new server's request, without what is left to its recipe. */
export const askedVariables = (
  recipe: Recipe | undefined,
  { values = {}, variables = [] }: Pick<Catalog.UnitCreate, "values" | "variables">,
): ReadonlyArray<PlainVariable> =>
  Arr.filter(
    [
      ...Arr.map(Record.toEntries(values), ([key, value]) => ({
        key,
        value,
        secret: recipe !== undefined && RecipeFormat.variableOf(recipe, key)?.secret === true,
      })),
      ...Arr.map(variables, ({ key, value, kind }) => ({ key, value, secret: kind === "secret" })),
    ],
    ({ key, value }) => !leftToRecipe(recipe, key, value),
  );

/** Seals what a new server is asked to have, with what its recipe adds. */
export const unitVariables = Effect.fn("UnitSpecs.unitVariables")(function* (
  secrets: Secrets["Service"],
  project: Catalog.Project,
  recipe: Recipe | undefined,
  input: Catalog.UnitCreate,
) {
  const asked = askedVariables(recipe, input);
  if (recipe === undefined && Record.size(input.values ?? {}) > 0) {
    return yield* invalid("Install values are for a server made from a recipe.");
  }
  if (recipe !== undefined) {
    const values = Arr.filter(
      asked,
      ({ key }) =>
        input.values?.[key] !== undefined || RecipeFormat.variableOf(recipe, key) !== undefined,
    );
    const resolved = RecipeCompile.resolveValues(
      recipe,
      Record.fromEntries(Arr.map(values, ({ key, value }) => [key, value])),
    );
    if (Result.isFailure(resolved)) return yield* invalid(resolved.failure.message);
  }
  const set = Arr.map(asked, ({ key }) => key);
  const defaults = yield* defaultsOf(recipe, project.id, set, false);
  return yield* sealAll(secrets, project.organisationId, [...asked, ...defaults]);
});

export const declaredShareGroup = (declared: ReadonlyArray<RecipeVolume>, target: string) =>
  declared.find((volume) => volume.target === target)?.shareGroup?.gid ?? null;

export const recipeOf = (revision: Ids.RecipeRevisionId) =>
  recipeAt(revision).pipe(
    Effect.catchTags({ RecipeInvalid: (bad) => Effect.fail(invalid(bad.message)) }),
  );

const RecipeIdRow = Schema.Struct({ id: Ids.RecipeId });

export const recipeIdOf = Effect.fn("UnitSpecs.recipeIdOf")(function* (
  revision: Ids.RecipeRevisionId,
) {
  const sql = yield* ReadSql;
  const row = yield* sql`
    SELECT r.id FROM recipe_revision v
    JOIN recipe r ON r.id = v.recipe_id AND r.deleted_at IS NULL
    WHERE v.id = ${revision}
  `.pipe(Rows.oneOption(RecipeIdRow));
  if (Option.isNone(row)) return yield* invalid(`No recipe holds revision ${revision}.`);
  return row.value.id;
});

export type UnitMount = Omit<Catalog.UnitMount, "volumeName">;

const SpecRow = Schema.Struct({
  before: Schema.fromJsonString(UnitSpec),
  from: Schema.NullOr(Ids.RecipeRevisionId),
  imageDigest: Schema.String,
});

/** The process the unit is set to, the recipe revision it is `from` and the image it is pinned to. */
export const recordedProcess = Effect.fn("UnitSpecs.recordedProcess")(function* (unit: Ids.UnitId) {
  const sql = yield* ReadSql;
  const row = yield* sql`
    SELECT s.spec_json AS before, s.recipe_revision_id AS "from", s.image_digest AS "imageDigest"
    FROM unit u JOIN effective_spec s ON s.id = u.desired_spec_id WHERE u.id = ${unit}
  `.pipe(Rows.oneOption(SpecRow));
  return Option.getOrElse(row, () => ({ before: null, from: null, imageDigest: null }));
});

const HeldTarget = Schema.Struct({
  target: Schema.String,
  kind: Schema.Literals(["file", "keys"]),
});

const targetsOf = ({ managedFiles, keyPatches }: Recipe) =>
  new Map<string, "file" | "keys">([
    ...Arr.map(managedFiles, ({ target }) => [target, "file"] as const),
    ...Arr.map(keyPatches, ({ target }) => [target, "keys"] as const),
  ]);

/** The files `recipe` declares, for a unit that ran `before`, if it ran one. */
export const recipeFiles = Effect.fn("UnitSpecs.recipeFiles")(function* (
  unit: Ids.UnitId,
  recipe: Recipe,
  before?: Recipe,
) {
  const sql = yield* ReadSql;
  const wanted = targetsOf(recipe);
  const earlier = before === undefined ? new Map<string, string>() : targetsOf(before);
  const held = yield* sql`
    SELECT target, 'file' AS kind FROM managed_file WHERE unit_id = ${unit}
    UNION ALL SELECT target, 'keys' AS kind FROM key_patch WHERE unit_id = ${unit}
  `.pipe(Rows.all(HeldTarget));
  for (const { target, kind } of held) {
    if (earlier.has(target) || (wanted.get(target) ?? kind) === kind) continue;
    return yield* invalid(`${target} is already the unit's own, managed another way.`);
  }
  const files: RecipeFiles = {
    managedFiles: Arr.map(recipe.managedFiles, ({ target, content, executable }) => ({
      target,
      content,
      executable: executable === true,
    })),
    keyPatches: recipe.keyPatches,
    removed: Arr.filter(Array.from(earlier.keys()), (target) => !wanted.has(target)),
  };
  return files;
});
