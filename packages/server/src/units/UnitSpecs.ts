/** Shared validation and normalization for unit specs, images, variables, and recipe files. */
import { Catalog, FileMode, Ids, RecipeFormat, RecipeVariables, Runtime } from "@alloco/contract";
import type { Recipe, Volume as RecipeVolume } from "@alloco/contract/recipe-format";
import { NodeArchitecture } from "@alloco/runtime/host/Architecture.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { imageTag } from "#builds/BuildKit.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import * as Environment from "#catalog/Environment.ts";
import type { StoredEdit } from "#catalog/VariableService.ts";
import { madeUpSecret } from "#recipes/format/Generated.ts";
import { readinessOfRecipe } from "#recipes/format/RecipeReadiness.ts";
import { recipeAt } from "#recipes/RecipeRevisions.ts";
import * as RecipeCompile from "#recipes/StepCompiler.ts";
import * as Templates from "#storage/Templates.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { Secrets } from "#store/Secrets.ts";
import { Invalid } from "#store/StoreErrors.ts";

import * as ContainerSpec from "./ContainerSpec.ts";

export const invalid = (detail: string) => Invalid.make({ code: "invalid_unit", detail });

const article = (kind: Catalog.UnitKind) => (kind === "app" ? "an app" : "a game");

/**
 * Refuses a recipe whose servers are another kind than `kind`, or that does not run on this node.
 * A new server can take the recipe's kind; a server moving to a revision keeps its own.
 */
export const refuseRecipeMisfit = Effect.fn("UnitSpecs.refuseRecipeMisfit")(function* (
  recipe: Recipe,
  kind: Catalog.UnitKind,
  moving: boolean,
) {
  if (recipe.kind !== kind) {
    const advice = moving ? "a server keeps its kind" : `use kind ${recipe.kind}`;
    return yield* invalid(
      `${recipe.name} makes ${article(recipe.kind)}, not ${article(kind)}: ${advice}.`,
    );
  }
  const architecture = yield* NodeArchitecture;
  const problem = RecipeFormat.architectureProblem(recipe, architecture);
  if (problem !== undefined) return yield* invalid(problem);
});

/** Every `{{NAME}}` the recipe's managed files and key patches name. */
const templateNames = (recipe: Recipe): ReadonlySet<string> => {
  const texts: ReadonlyArray<string> = [
    ...Arr.map(recipe.managedFiles, (file) => file.content),
    ...Arr.flatMap(recipe.keyPatches, (patch) =>
      Arr.filterMap(patch.entries, (entry) =>
        typeof entry.value === "string" ? Result.succeed(entry.value) : Result.failVoid,
      ),
    ),
  ];
  return new Set(
    Arr.flatMap(texts, (text) =>
      Result.getOrElse(Templates.namesOf(text), (): ReadonlyArray<string> => []),
    ),
  );
};

/**
 * Refuses a new server that keeps private a port whose host number its recipe writes into a file:
 * it would install, then never start.
 */
export const refuseUnpublishedPorts = Effect.fn("UnitSpecs.refuseUnpublishedPorts")(function* (
  recipe: Recipe,
  ports: ReadonlyArray<Catalog.PortCreate>,
) {
  const named = templateNames(recipe);
  for (const port of recipe.ports) {
    const builtin = Templates.portBuiltin(port.name);
    if (!named.has(builtin)) continue;
    const asked = Arr.findFirst(
      ports,
      (each) => each.containerPort === port.containerPort && each.protocol === port.protocol,
    );
    if (Option.isSome(asked) && (asked.value.hostPort ?? null) !== null) continue;
    return yield* invalid(
      `${recipe.name} needs its ${port.name} port (${port.containerPort}/${port.protocol}) published: it writes {{${builtin}}} into its files. Publish that port.`,
    );
  }
});

export const StoredVariable = Schema.Union([
  Schema.Struct({
    key: Schema.String,
    kind: Schema.Literal("value"),
    value: Schema.String,
  }),
  Schema.Struct({
    key: Schema.String,
    kind: Schema.Literal("secret"),
    secretVersionId: Ids.SecretVersionId,
  }),
]);
export type StoredVariable = typeof StoredVariable.Type;

const RecipeFiles = Schema.Struct({
  managedFiles: Schema.Array(
    Schema.Struct({
      target: Schema.String,
      content: Schema.String,
      executable: Schema.Boolean,
    }),
  ),
  keyPatches: Schema.Array(
    Schema.Struct({
      target: Schema.String,
      format: Runtime.PatchFormat,
      entries: Schema.Array(Schema.Struct({ key: Schema.String, value: Runtime.PatchScalar })),
    }),
  ),
  removed: Schema.Array(Schema.String),
});
export type RecipeFiles = typeof RecipeFiles.Type;

/** Requested process spec; if `user` is omitted, the pin step resolves the image's `USER`. */
export const AskedSpec = Schema.Struct({
  ...Struct.omit(ContainerSpec.UnitSpec.fields, ["userFromImage"]),
  user: Schema.optionalKey(ContainerSpec.UnitSpec.fields.user),
});
export type AskedSpec = typeof AskedSpec.Type;

const MiB = 1024 * 1024;
const DEFAULT_TMPFS_MIB = 64;

export const specOfRecipe = (recipe: Recipe): ContainerSpec.UnitSpec => {
  const runtime = recipe.runtime;
  return {
    image: runtime.image,
    user: runtime.user,
    ...(runtime.entrypoint === undefined ? {} : { entrypoint: runtime.entrypoint }),
    ...(runtime.cmd === undefined ? {} : { cmd: runtime.cmd }),
    ...(runtime.workingDir === undefined ? {} : { workingDir: runtime.workingDir }),
    console: runtime.console,
    ...(recipe.tmpfs.length === 0 ? {} : { tmpfs: RecipeCompile.tmpfsOf(recipe.tmpfs) }),
    ...(runtime.stopGraceSeconds === undefined
      ? {}
      : { stopGraceSeconds: runtime.stopGraceSeconds }),
    ...(runtime.stopSignal === undefined ? {} : { stopSignal: runtime.stopSignal }),
    ...(runtime.ipv4Only === true ? { ipv4Only: true } : {}),
    ...(runtime.env === undefined ? {} : { env: runtime.env }),
    ...readinessOfRecipe(recipe),
  };
};

const checkTmpfs = Effect.fn("UnitSpecs.checkTmpfs")(function* (
  entries: ReadonlyArray<Catalog.ProcessTmpfs>,
) {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) {
      return yield* invalid(`tmpfs path ${entry.path} is listed twice.`);
    }
    seen.add(entry.path);
    if (entry.mode !== undefined && FileMode.parseTmpfsOctal(entry.mode) === undefined) {
      return yield* invalid(`tmpfs mode ${entry.mode} is not a valid 4-digit octal mode.`);
    }
  }
});

const tmpfsOf = (entries: ReadonlyArray<Catalog.ProcessTmpfs>) =>
  Arr.map(entries, (entry) => {
    const mode = entry.mode === undefined ? undefined : FileMode.parseTmpfsOctal(entry.mode);
    return {
      path: entry.path,
      sizeBytes: (entry.sizeMiB ?? DEFAULT_TMPFS_MIB) * MiB,
      ...(mode === undefined ? {} : { mode }),
    };
  });

/**
 * Rejects bare image IDs, hex prefixes, and `alloco.local/` build tags so registry references
 * cannot address node-local images (builds must be referenced via `buildId` within the same project).
 */
const NODE_LOCAL_IMAGE = /^(?:sha256:|alloco\.local\/|[0-9a-f]+$)/u;

const checkImage = Effect.fn("UnitSpecs.checkImage")(function* (
  project: Ids.ProjectId,
  process: Catalog.ProcessInput,
) {
  if (process.buildId !== undefined && process.buildId !== null) {
    yield* BuildRows.deployable(project, process.buildId).pipe(
      Effect.catchTags({ BuildNotDeployable: (refused) => Effect.fail(invalid(refused.detail)) }),
    );
    return;
  }
  if (process.image === undefined || NODE_LOCAL_IMAGE.test(process.image)) {
    return yield* invalid(
      "Name a registry image, or deploy a build by its buildId: an image id or alloco.local/ is not one.",
    );
  }
});

/** Capabilities in their canonical order, once each, so a reordered list pins nothing again. */
const capabilitiesOf = (asked: ReadonlyArray<Catalog.UnitCapability>) =>
  Arr.filter(Catalog.UNIT_CAPABILITIES, (capability) => asked.includes(capability));

export const askedSpec = (process: Catalog.ProcessInput): AskedSpec => {
  const { user, entrypoint, cmd, workingDir, stopGraceSeconds, tmpfs, capAdd, shmSizeBytes } =
    process;
  const { readiness } = process;
  return {
    image:
      process.buildId === undefined || process.buildId === null
        ? (process.image ?? "")
        : imageTag(process.buildId),
    ...(user === undefined || user === null ? {} : { user }),
    ...(entrypoint === undefined || entrypoint === null ? {} : { entrypoint }),
    ...(cmd === undefined || cmd === null ? {} : { cmd }),
    ...(workingDir === undefined || workingDir === null ? {} : { workingDir }),
    ...(process.console === undefined ? {} : { console: process.console }),
    ...(tmpfs === undefined || tmpfs.length === 0 ? {} : { tmpfs: tmpfsOf(tmpfs) }),
    ...(stopGraceSeconds === undefined || stopGraceSeconds === null ? {} : { stopGraceSeconds }),
    ...(capAdd === undefined || capAdd.length === 0 ? {} : { capAdd: capabilitiesOf(capAdd) }),
    ...(shmSizeBytes === undefined || shmSizeBytes === null ? {} : { shmSizeBytes }),
    // `running` is what a spec without one means.
    ...(readiness === undefined || readiness === null || readiness.type === "running"
      ? {}
      : { readiness }),
  };
};

/**
 * Refuses a `/dev/shm` larger than the memory limit: it is a tmpfs charged to the container's
 * memory cgroup, and swap is off, so filling it past the limit would OOM-kill the server where a
 * smaller one fails a write with ENOSPC.
 */
export const fitsMemory = (
  spec: { readonly shmSizeBytes?: number | undefined } | null | undefined,
  limits: Catalog.UnitLimits,
) =>
  spec?.shmSizeBytes === undefined || spec.shmSizeBytes <= limits.memoryMiB * MiB
    ? Effect.void
    : Effect.fail(
        invalid(
          `/dev/shm (${Math.ceil(spec.shmSizeBytes / MiB)} MiB) is larger than the memory limit (${limits.memoryMiB} MiB): shrink it or raise the limit.`,
        ),
      );

export const specOfProcess = Effect.fn("UnitSpecs.specOfProcess")(function* (
  project: Ids.ProjectId,
  process: Catalog.ProcessInput,
) {
  yield* checkImage(project, process);
  yield* checkTmpfs(process.tmpfs ?? []);
  return askedSpec(process);
});

export const limitsOfRecipe = (recipe: Recipe): Catalog.UnitLimits => ({
  cpuMillis: recipe.limits.cpuMillis,
  memoryMiB: recipe.limits.memoryMiB,
  pidsLimit: Math.min(recipe.limits.pidsLimit, Catalog.LIMIT_BOUNDS.pidsLimit.max),
});

export const sealAll = Effect.fn("UnitSpecs.sealAll")(function* (
  secrets: Secrets["Service"],
  org: Ids.OrgId,
  variables: ReadonlyArray<{
    readonly key: string;
    readonly secret: boolean;
    readonly value: string;
  }>,
) {
  const keys = Arr.map(variables, (variable) => variable.key);
  const twice = Arr.filter(keys, (key, index) => keys.indexOf(key) !== index);
  if (twice.length > 0) return yield* invalid(`${twice[0]} is set twice.`);
  return yield* Effect.forEach(
    variables,
    Effect.fnUntraced(function* (variable) {
      if (!variable.secret) {
        const plain: StoredVariable = { key: variable.key, kind: "value", value: variable.value };
        return plain;
      }
      const secretVersionId = yield* secrets.createVersion({
        scope: `org:${org}`,
        keyName: variable.key,
        plaintext: Redacted.make(variable.value),
      });
      const sealed: StoredVariable = { key: variable.key, kind: "secret", secretVersionId };
      return sealed;
    }),
    { concurrency: 1 },
  );
});

interface PlainVariable {
  readonly key: string;
  readonly secret: boolean;
  readonly value: string;
}

export const NO_FILES: RecipeFiles = { managedFiles: [], keyPatches: [], removed: [] };

export const declaredFiles = (recipe: Recipe): RecipeFiles => ({
  managedFiles: Arr.map(recipe.managedFiles, (file) => ({
    target: file.target,
    content: file.content,
    executable: file.executable === true,
  })),
  keyPatches: Arr.map(recipe.keyPatches, (patch) => ({
    target: patch.target,
    format: patch.format,
    entries: patch.entries,
  })),
  removed: [],
});

const kindProblem = (recipe: Recipe | undefined, variable: PlainVariable) => {
  const declared = recipe && RecipeFormat.variableOf(recipe, variable.key);
  if (declared === undefined) return undefined;
  if (declared.secret && !variable.secret) {
    return `${variable.key} is a secret of the recipe: set it as one.`;
  }
  return declared.type !== "string" && variable.secret
    ? `${variable.key} is a ${declared.type} of the recipe: set it as a plain value.`
    : undefined;
};

const checkKinds = Effect.fn("UnitSpecs.checkKinds")(function* (
  recipe: Recipe | undefined,
  given: ReadonlyArray<PlainVariable>,
) {
  for (const variable of given) {
    const problem = kindProblem(recipe, variable);
    if (problem !== undefined) return yield* invalid(problem);
  }
});

/** A variable's value as a change leaves it; a secret's plaintext is known only from the change. */
type Held =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "secret"; readonly value?: string | undefined };

/** Edits to one layer of a unit's variables: a key's new value, or `null` once removed. */
type Layer = ReadonlyMap<string, Held | null>;

interface Change {
  readonly own?: Layer | undefined;
  readonly project?: Layer | undefined;
  /** The change writes the recipe's defaults as the unit's own values where it has none (a move). */
  readonly writesDefaults?: boolean | undefined;
  /** Judges only the variables whose value the change may alter; every declared one otherwise. */
  readonly touchedOnly?: boolean | undefined;
}

interface Misfit {
  readonly problem: string;
  /** The value comes from the unit's project. */
  readonly inherited: boolean;
}

const layerOf = (edits: ReadonlyArray<StoredEdit>): Layer =>
  new Map(
    Arr.flatMap(edits, (edit) => {
      if (edit.op === "keep") return [];
      const held: Held | null =
        edit.op === "remove" ? null : { kind: edit.kind, value: edit.value };
      return [[edit.key, held] as const];
    }),
  );

const layered = (stored: ReadonlyArray<Environment.Entry>, edits: Layer | undefined) => {
  const held = new Map<string, Held>(
    Arr.map(stored, ({ key, value }) => [
      key,
      value.kind === "value" ? { kind: "value", value: value.value } : { kind: "secret" },
    ]),
  );
  for (const [key, edit] of edits ?? []) {
    if (edit === null) held.delete(key);
    else held.set(key, edit);
  }
  return held;
};

const heldProblem = (
  key: string,
  declared: Recipe["variables"][string],
  held: Held | undefined,
) => {
  if (held?.kind === "value" && declared.secret) {
    return `${key} must be stored as a secret`;
  }
  if (held?.kind === "secret" && declared.type !== "string") {
    return `${key} is a ${declared.type} of the recipe: set it as a plain value`;
  }
  if (held?.kind === "secret" && held.value === undefined) return undefined;
  return RecipeVariables.valueProblem(key, declared, held?.value ?? declared.default ?? "");
};

/**
 * Judges the value each variable `recipe` declares takes for `unit` after `change`: its own value
 * over its project's, else the recipe's default. A typed variable cannot be held by a secret; a
 * stored secret is not opened, so it satisfies a string variable as it stands.
 */
const misfitAfter = Effect.fn("UnitSpecs.misfitAfter")(function* (
  unit: Ids.UnitId,
  recipe: Recipe,
  change: Change,
) {
  const environment = yield* Environment.read(unit);
  const own = layered(environment.own, change.own);
  const project = layered(environment.project, change.project);
  for (const [key, declared] of Record.toEntries(recipe.variables)) {
    // A move does not write a default where the project sets the key. The project's value is used.
    const writes = !own.has(key) && !project.has(key);
    if (change.writesDefaults === true && declared.default !== undefined && writes) {
      own.set(key, { kind: "value", value: declared.default });
    }
    const touched =
      change.own?.has(key) === true || (change.project?.has(key) === true && !own.has(key));
    if (change.touchedOnly === true && !touched) continue;
    let mine = own.get(key);
    // Match writeMovedDefaults: a move seals existing unit values. Clearing a generated
    // value exposes the project fallback, which the move cannot seal on the unit's behalf.
    if (change.writesDefaults === true && declared.secret && mine?.kind === "value") {
      mine =
        mine.value === "" && declared.generate !== undefined
          ? undefined
          : { kind: "secret", value: mine.value };
    }
    const held = mine ?? project.get(key);
    const problem = heldProblem(key, declared, held);
    if (problem !== undefined) {
      const misfit: Misfit = { problem, inherited: mine === undefined && held !== undefined };
      return Option.some(misfit);
    }
  }
  return Option.none<Misfit>();
});

/**
 * A value a move sets on the server: a secret's plaintext is known while the move is asked, and
 * only its sealed version once the move is journaled.
 */
export type MovedValue =
  | { readonly key: string; readonly kind: "value"; readonly value: string }
  | { readonly key: string; readonly kind: "secret"; readonly value?: string | undefined };

/** The server's own variables as `values` leave them, for `refuseMisfit`. */
export const movedLayer = (values: ReadonlyArray<MovedValue>): Layer =>
  new Map(Arr.map(values, ({ key, ...held }) => [key, held]));

/**
 * The values asked with a move to `recipe`. They go with a move only, and only for variables the
 * revision declares; a secret is one the recipe declares secret, and a secret it makes up left
 * empty is left to it.
 */
export const movedValuesOf = Effect.fn("UnitSpecs.movedValuesOf")(function* (
  recipe: Recipe | undefined,
  values: Readonly<Record<string, string>> | undefined,
) {
  const asked = Record.toEntries(values ?? {});
  if (asked.length === 0) return [];
  if (recipe === undefined) {
    return yield* invalid("Values go with a move: send the recipeRevisionId they are for.");
  }
  const moved: Array<MovedValue> = [];
  for (const [key, value] of asked) {
    const declared = RecipeFormat.variableOf(recipe, key);
    if (declared === undefined) {
      return yield* invalid(`${recipe.name} declares no ${key}: values are for its variables.`);
    }
    if (value === "" && declared.generate !== undefined) continue;
    moved.push(declared.secret ? { key, kind: "secret", value } : { key, kind: "value", value });
  }
  return moved;
});

/** Refuses `change` when `recipe` would not fit what `unit` runs it with afterwards. */
export const refuseMisfit = Effect.fn("UnitSpecs.refuseMisfit")(function* (
  unit: Ids.UnitId,
  recipe: Recipe,
  change: Change,
  advice = "",
) {
  const misfit = yield* misfitAfter(unit, recipe, change);
  if (Option.isNone(misfit)) return;
  const { problem, inherited } = misfit.value;
  return yield* invalid(`${problem}${inherited ? " (the project's value)" : ""}.${advice}`);
});

/** Refuses edits that leave a variable the unit's pinned recipe declares the wrong kind or type. */
export const checkRecipeEdits = Effect.fn("UnitSpecs.checkRecipeEdits")(function* (
  unit: Ids.UnitId,
  edits: ReadonlyArray<StoredEdit>,
) {
  const { from } = yield* recordedProcess(unit);
  if (from === null) return;
  const recipe = yield* recipeOf(from);
  yield* checkKinds(
    recipe,
    Arr.flatMap(edits, (edit) =>
      edit.op === "set"
        ? [{ key: edit.key, value: edit.value, secret: edit.kind === "secret" }]
        : [],
    ),
  );
  yield* refuseMisfit(unit, recipe, { own: layerOf(edits), touchedOnly: true });
});

/** The length the unit's recipe gives a secret it generates itself, if it has one named `key`. */
export const generatedLength = Effect.fn("UnitSpecs.generatedLength")(function* (
  unit: Ids.UnitId,
  key: string,
) {
  const { from } = yield* recordedProcess(unit);
  return from === null ? undefined : (yield* recipeOf(from)).variables[key]?.generate?.length;
});

const RecipeUnitRow = Schema.Struct({
  id: Ids.UnitId,
  name: Schema.String,
  recipe_revision_id: Ids.RecipeRevisionId,
});

/** Refuses project variable edits that leave a recipe server inheriting a value it cannot take. */
export const checkProjectEdits = Effect.fn("UnitSpecs.checkProjectEdits")(function* (
  project: Ids.ProjectId,
  edits: ReadonlyArray<StoredEdit>,
) {
  const sql = yield* ReadSql;
  const units = yield* sql`
    SELECT u.id, u.name, s.recipe_revision_id FROM unit u
    JOIN effective_spec s ON s.id = u.desired_spec_id
    WHERE u.project_id = ${project} AND u.deleted_at IS NULL AND s.recipe_revision_id IS NOT NULL
    ORDER BY u.name, u.id
  `.pipe(Rows.all(RecipeUnitRow));
  const change: Change = { project: layerOf(edits), touchedOnly: true };
  for (const unit of units) {
    // A revision this parser no longer reads runs no recipe step, so it cannot block the project.
    const recipe = yield* recipeAt(unit.recipe_revision_id).pipe(
      Effect.asSome,
      Effect.catchTags({ RecipeInvalid: () => Effect.succeedNone }),
    );
    if (Option.isNone(recipe)) continue;
    const misfit = yield* misfitAfter(unit.id, recipe.value, change);
    if (Option.isSome(misfit)) {
      return yield* Invalid.make({
        code: "invalid_variable_edit",
        detail: `For server "${unit.name}": ${misfit.value.problem}.`,
      });
    }
  }
});

const KeyRow = Schema.Struct({ key: Schema.String });

/** The keys `project` sets for all its servers. */
export const projectKeys = (project: Ids.ProjectId) =>
  ReadSql.use((sql) =>
    sql`SELECT key FROM variable WHERE project_id = ${project}`.pipe(
      Rows.all(KeyRow),
      Effect.map((rows) => new Set(Arr.map(rows, (row) => row.key))),
    ),
  );

/**
 * The values `recipe` gives each variable neither `given` nor `existing` sets: its default, or a
 * secret made up now where it says to generate one. A secret the project already sets (`shared`)
 * is not made up: the project's value is the one its servers agree on, such as a proxy's
 * forwarding secret.
 */
export const defaultsOf = (
  recipe: Recipe | undefined,
  given: ReadonlyArray<PlainVariable>,
  existing: ReadonlySet<string>,
  shared: ReadonlySet<string>,
) =>
  Effect.sync((): ReadonlyArray<PlainVariable> => {
    const named = new Set(Arr.map(given, (variable) => variable.key));
    return Arr.filterMap(Record.toEntries(recipe?.variables ?? {}), ([key, declared]) => {
      if (named.has(key) || existing.has(key)) return Result.failVoid;
      if (declared.generate !== undefined) {
        if (shared.has(key)) return Result.failVoid;
        const value = madeUpSecret(declared.generate.length);
        return Result.succeed({ key, value, secret: true });
      }
      return declared.default === undefined
        ? Result.failVoid
        : Result.succeed({ key, value: declared.default, secret: declared.secret });
    });
  });

export const declaredShareGroup = (declared: ReadonlyArray<RecipeVolume>, target: string) =>
  Option.getOrNull(
    Option.flatMap(
      Arr.findFirst(declared, (volume) => volume.target === target),
      (volume) => Option.fromNullishOr(volume.shareGroup?.gid),
    ),
  );

const decodeUnitSpec = Schema.decodeUnknownEffect(AskedSpec);

/** Validates `spec` against `ContainerSpec.UnitSpec` at save time so an unstartable one fails early. */
export const startable = (spec: AskedSpec) =>
  decodeUnitSpec(spec).pipe(
    Effect.mapError((issue) => invalid(`The process cannot start: ${issue.message}.`)),
  );

export const recipeOf = (revision: Ids.RecipeRevisionId) =>
  recipeAt(revision).pipe(
    Effect.catchTags({ RecipeInvalid: (bad) => Effect.fail(invalid(bad.message)) }),
  );

const RecipeIdRow = Schema.Struct({ recipe_id: Ids.RecipeId });

export const recipeIdOf = Effect.fn("UnitSpecs.recipeIdOf")(function* (
  revision: Ids.RecipeRevisionId,
) {
  const sql = yield* ReadSql;
  const [row] = yield* sql`
    SELECT v.recipe_id FROM recipe_revision v
    JOIN recipe r ON r.id = v.recipe_id AND r.deleted_at IS NULL
    WHERE v.id = ${revision}
  `.pipe(Rows.all(RecipeIdRow));
  if (row === undefined) return yield* invalid(`No recipe holds revision ${revision}.`);
  return row.recipe_id;
});

const MountRow = Schema.Struct({
  volume_id: Ids.VolumeId,
  target: Schema.String,
  read_only: Schema.Literals([0, 1]),
});
type MountRow = typeof MountRow.Type;

export const mountsOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
    SELECT volume_id, target, read_only FROM mount WHERE unit_id = ${unit} ORDER BY volume_id
  `.pipe(Rows.all(MountRow)),
  );

const SpecRow = Schema.Struct({
  spec_json: Schema.fromJsonString(ContainerSpec.UnitSpec),
  recipe_revision_id: Schema.NullOr(Ids.RecipeRevisionId),
});

const desiredOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
    SELECT s.spec_json, s.recipe_revision_id FROM unit u
    JOIN effective_spec s ON s.id = u.desired_spec_id WHERE u.id = ${unit}
  `.pipe(Rows.oneOption(SpecRow)),
  );

const plainOf = (variables: ReadonlyArray<Catalog.VariableInput> | undefined) =>
  Arr.map(variables ?? [], (variable) => ({
    key: variable.key,
    value: variable.value,
    secret: variable.kind === "secret",
  }));

/** An empty value for a secret the recipe makes up is one left empty: it is made up. */
const leftToRecipe = (recipe: Recipe | undefined, key: string, value: string) =>
  value === "" &&
  recipe !== undefined &&
  RecipeFormat.variableOf(recipe, key)?.generate !== undefined;

/** Whether a new server's request sets a secret itself, beyond what its recipe gives it. */
export const setsSecret = (
  recipe: Recipe | undefined,
  asked: Readonly<Record<string, string>>,
  given: ReadonlyArray<Catalog.VariableInput>,
) =>
  Arr.some(
    Record.toEntries(asked),
    ([key, value]) =>
      recipe !== undefined &&
      RecipeFormat.variableOf(recipe, key)?.secret === true &&
      !leftToRecipe(recipe, key, value),
  ) ||
  Arr.some(given, ({ key, kind, value }) => kind === "secret" && !leftToRecipe(recipe, key, value));

export const unitVariables = Effect.fn("UnitSpecs.unitVariables")(function* (
  secrets: Secrets["Service"],
  project: Catalog.Project,
  recipe: Recipe | undefined,
  asked: Readonly<Record<string, string>>,
  given: ReadonlyArray<Catalog.VariableInput>,
) {
  const declaredAs = (key: string) => recipe && RecipeFormat.variableOf(recipe, key);
  const unset = (key: string, value: string) => leftToRecipe(recipe, key, value);
  const values = Record.filter(asked, (value, key) => !unset(key, value));
  const variables = plainOf(Arr.filter(given, (variable) => !unset(variable.key, variable.value)));
  if (recipe === undefined && Record.size(values) > 0) {
    return yield* invalid("Install values are for a server made from a recipe.");
  }
  if (recipe !== undefined) {
    const declared = Arr.filter(variables, (variable) => declaredAs(variable.key) !== undefined);
    const asked = { ...values, ...Record.fromEntries(Arr.map(declared, (v) => [v.key, v.value])) };
    const resolved = RecipeCompile.resolveValues(recipe, asked, "plan");
    if (Result.isFailure(resolved)) return yield* invalid(resolved.failure.message);
  }
  const fromValues = Arr.map(Record.toEntries(values), ([key, value]) => ({
    key,
    value,
    secret: declaredAs(key)?.secret === true,
  }));
  const all = [...fromValues, ...variables];
  yield* checkKinds(recipe, all);
  const shared = yield* projectKeys(project.id);
  const defaults = yield* defaultsOf(recipe, all, new Set(), shared);
  return yield* sealAll(secrets, project.organisationId, [...all, ...defaults]);
});

export const recordedProcess = Effect.fn("UnitSpecs.recordedProcess")(function* (unit: Ids.UnitId) {
  const current = yield* desiredOf(unit);
  const before = Option.getOrNull(Option.map(current, (row) => row.spec_json));
  const from = Option.getOrNull(
    Option.flatMap(current, (row) => Option.fromNullishOr(row.recipe_revision_id)),
  );
  return { before, from };
});

const PinRow = Schema.Struct({ image_ref: Schema.String, image_digest: Schema.String });

/** The digest the unit's saved process holds for `image`, if that is the image it names. */
export const heldDigest = Effect.fn("UnitSpecs.heldDigest")(function* (
  unit: Ids.UnitId,
  image: string,
) {
  const sql = yield* ReadSql;
  const row = yield* sql`
    SELECT s.image_ref, s.image_digest FROM unit u
    JOIN effective_spec s ON s.id = u.desired_spec_id WHERE u.id = ${unit}
  `.pipe(Rows.oneOption(PinRow));
  return Option.map(
    Option.filter(row, (pin) => pin.image_ref === image),
    (pin) => pin.image_digest,
  );
});

export const runningRecipe = Effect.fn("UnitSpecs.runningRecipe")(function* (
  unitId: Ids.UnitId,
  recipeId: Ids.RecipeId | null,
) {
  if (recipeId === null) return yield* invalid(`${unitId} runs no recipe.`);
  const { from: revision } = yield* recordedProcess(unitId);
  if (revision === null) return yield* invalid(`${unitId} runs no recipe revision yet.`);
  const recipe = yield* recipeOf(revision);
  return { revision, recipe };
});

const HeldTarget = Schema.Struct({
  target: Schema.String,
  kind: Schema.Literals(["file", "keys"]),
});

/**
 * Computes managed-file and key-patch changes when moving between recipe revisions. Reports a
 * `clash` if the new revision declares a target the unit already owns as the opposite kind.
 */
export const movedRecipeFiles = Effect.fn("UnitSpecs.movedRecipeFiles")(function* (
  unit: Ids.UnitId,
  fromRecipe: Recipe | undefined,
  toRecipe: Recipe,
) {
  const sql = yield* ReadSql;
  const from = fromRecipe === undefined ? NO_FILES : declaredFiles(fromRecipe);
  const to = declaredFiles(toRecipe);
  const owned = new Set([
    ...Arr.map(from.managedFiles, (file) => file.target),
    ...Arr.map(from.keyPatches, (patch) => patch.target),
  ]);
  const wanted = [
    ...Arr.map(to.managedFiles, (file) => [file.target, "file"] as const),
    ...Arr.map(to.keyPatches, (patch) => [patch.target, "keys"] as const),
  ];
  const held = yield* sql`
    SELECT target, 'file' AS kind FROM managed_file WHERE unit_id = ${unit}
    UNION ALL SELECT target, 'keys' AS kind FROM key_patch WHERE unit_id = ${unit}
  `.pipe(Rows.all(HeldTarget));
  const clash = Arr.findFirst(held, (row) =>
    Arr.some(
      wanted,
      ([target, kind]) => target === row.target && kind !== row.kind && !owned.has(target),
    ),
  );
  const kept = new Set(Arr.map(wanted, ([target]) => target));
  const files: RecipeFiles = {
    ...to,
    removed: Arr.filter(Arr.fromIterable(owned), (target) => !kept.has(target)),
  };
  return { clash: Option.getOrUndefined(Option.map(clash, (row) => row.target)), from, files };
});
