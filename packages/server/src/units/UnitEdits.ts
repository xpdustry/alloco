/**
 * An edit of a server's settings: `planEdit` reads what it changes and refuses what cannot be,
 * `applyEdit` writes it. An edit that pins an image or prepares volumes first is planned again in
 * the commit that saves it, so what is written always follows from what is there.
 */
import { Access, Catalog, type Events, Ids, RecipeVariables } from "@alloco/contract";
import { type Recipe, type Volume, variableOf } from "@alloco/contract/recipe-format";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { refuseCustomProcess, refuseUnallowedRecipe } from "#access/Organisations.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { UnitSpec } from "#catalog/UnitRows.ts";
import { fetchUnit, type Located, processInput, sameProcess } from "#catalog/UnitRows.ts";
import { sameUnits, type Sees, staleUnit, updateRecord } from "#catalog/Units.ts";
import { type StoredVariable, writeVariable } from "#catalog/Variables.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import { checkedBy } from "#recipes/RecipeRevisions.ts";
import { mutateInTx, refuseSharedPlaces } from "#storage/ManagedFilePlacement.ts";
import type { ManagedFiles } from "#storage/ManagedFiles.ts";
import { settleOwnership } from "#storage/VolumeMounts.ts";
import { fetchVolume, incompleteFiles } from "#storage/VolumeRows.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { Secrets } from "#store/Secrets.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { writeDesired } from "./UnitContainers.ts";
import * as UnitSpecs from "./UnitSpecs.ts";
import { invalid } from "./UnitSpecs.ts";
import { writeFiles, writeMounts } from "./UnitWrites.ts";

export interface Pinned {
  readonly spec: UnitSpec;
  readonly imageDigest: string;
}

export interface Applying {
  readonly sees: Sees;
  readonly actor: string;
  /** The operation that saves the edit, if one does. */
  readonly operationId: Ids.OperationId | null;
  readonly secrets: Secrets["Service"];
  /** `null` while the edit is only checked, before its image is pinned. */
  readonly pinned: Pinned | null;
  /** The plan's `values`, sealed. */
  readonly values: ReadonlyArray<StoredVariable>;
}

export const mountRefusal = (refused: { readonly message: string }) =>
  Effect.fail(Invalid.make({ code: "invalid_volume", detail: refused.message }));

export const requireRecipeMounts = (
  declared: ReadonlyArray<Volume>,
  mounts: ReadonlyArray<{ readonly target: string }>,
) => {
  const missing = declared.find(({ target }) => !mounts.some((mount) => mount.target === target));
  return missing === undefined
    ? Effect.void
    : Effect.fail(
        invalid(`The recipe's ${missing.name} volume needs a mount at ${missing.target}.`),
      );
};

export const projectVolume = Effect.fn("UnitEdits.projectVolume")(function* (
  project: Ids.ProjectId,
  volumeId: Ids.VolumeId,
) {
  const volume = yield* fetchVolume(volumeId);
  if (volume.projectId !== project) {
    return yield* invalid(
      `${volume.id} belongs to another project; a server mounts only its own project's volumes.`,
    );
  }
  if (volume.incomplete !== undefined) return yield* incompleteFiles(volumeId);
});

const movedTo = Effect.fn("UnitEdits.movedTo")(function* (
  { unit }: Located,
  revision: Ids.RecipeRevisionId,
) {
  if ((yield* UnitSpecs.recipeIdOf(revision)) !== unit.recipeId) {
    return yield* invalid("A server moves only to another revision of its own recipe.");
  }
  const recipe = yield* UnitSpecs.recipeOf(revision);
  yield* UnitSpecs.refuseRecipeMisfit(recipe, unit.kind, true);
  return recipe;
});

/** `patch` over the saved process, one level deep; a `null` in it leaves the field out. */
const patched = (before: UnitSpec | null, patch: Catalog.ProcessPatch): Catalog.ProcessInput => {
  const saved: Catalog.ProcessInput = before === null ? {} : processInput(before);
  const repointed = patch.image !== undefined || (patch.buildId ?? null) !== null;
  const { console, tmpfs, capAdd, ...merged } = {
    ...(repointed ? Struct.omit(saved, ["image", "buildId"]) : saved),
    ...patch,
  };
  return {
    ...merged,
    ...(console === undefined || console === null ? {} : { console }),
    ...(tmpfs === undefined || tmpfs === null ? {} : { tmpfs }),
    ...(capAdd === undefined || capAdd === null ? {} : { capAdd }),
  };
};

/** The process an edit asks for, or `null` where it is the one the server has. */
const askedProcess = Effect.fn("UnitEdits.askedProcess")(function* (
  { unit }: Located,
  patch: Catalog.ProcessPatch | undefined,
  { before, from }: Effect.Success<ReturnType<typeof UnitSpecs.recordedProcess>>,
  moved: boolean,
) {
  if (patch === undefined) return null;
  const process = patched(before, patch);
  if (before !== null) {
    const asked = UnitSpecs.askedSpec(process);
    const readiness = yield* checkedBy({ readiness: before.readiness, recipeRevisionId: from });
    if (sameProcess(before, asked) || sameProcess({ ...before, readiness }, asked)) return null;
  }
  if (moved || from !== null || unit.recipeId !== null) {
    return yield* invalid(
      "A server made from a recipe runs its recipe's process: move it to another revision of its recipe instead.",
    );
  }
  return yield* UnitSpecs.specOfProcess(unit.projectId, process);
});

const editedMounts = (
  mounted: ReadonlyArray<Catalog.UnitMount>,
  asked: Catalog.UnitUpdate["mounts"],
) => {
  if (asked === undefined) return null;
  const wanted = Arr.map(asked, ({ volumeId, target, readOnly = false }): UnitSpecs.UnitMount => ({
    volumeId,
    target,
    readOnly,
  }));
  const current = Arr.map(mounted, (mount): UnitSpecs.UnitMount =>
    Struct.omit(mount, ["volumeName"]),
  );
  const isIn = (mounts: ReadonlyArray<UnitSpecs.UnitMount>) => (mount: UnitSpecs.UnitMount) =>
    mounts.some((each) => Equal.equals(each, mount));
  return {
    wanted,
    attach: wanted.filter((mount) => !isIn(current)(mount)),
    detach: current.filter((mount) => !isIn(wanted)(mount)).map(({ volumeId }) => volumeId),
  };
};

const isUnprepared = ({ volumeId }: UnitSpecs.UnitMount) =>
  Effect.map(fetchVolume(volumeId), ({ allocation }) => {
    const preparation = allocation?.preparation;
    return preparation === undefined || !isPrepared(preparation);
  });

/** The values sent with a move, for the variables its revision declares. */
const movedValues = Effect.fn("UnitEdits.movedValues")(function* (
  { unit }: Located,
  input: Catalog.UnitUpdate,
  recipe: Recipe | null,
) {
  const asked = Record.toEntries(input.values ?? {});
  if (asked.length === 0) return [];
  if (recipe === null) {
    if (input.recipeRevisionId === undefined) {
      return yield* invalid("Values go with a move: send the recipeRevisionId they are for.");
    }
    // A retry of a move saved since is told the server changed, as any stale edit is.
    if (input.revision !== unit.revision) return yield* staleUnit(input.revision);
    return yield* invalid(
      "The server is already set to this revision, so the values have no move to go with. Change them in its variables.",
    );
  }
  const values: Array<{ key: string; value: string; secret: boolean }> = [];
  for (const [key, value] of asked) {
    const declared = variableOf(recipe, key);
    if (declared === undefined) {
      return yield* invalid(`${recipe.name} declares no ${key}: values are for its variables.`);
    }
    if (UnitSpecs.leftToRecipe(recipe, key, value)) continue;
    const problem = RecipeVariables.valueProblem(key, declared, value);
    if (problem !== undefined) return yield* invalid(`${problem}.${MOVE_ADVICE}`);
    values.push({ key, value, secret: declared.secret });
  }
  return values;
});

const MOVE_ADVICE = " Send its value with the move, or change it in the server's variables first.";

export const planEdit = Effect.fn("UnitEdits.planEdit")(function* (
  located: Located,
  input: Catalog.UnitUpdate,
) {
  const { unit } = located;
  const recorded = yield* UnitSpecs.recordedProcess(unit.id);
  const { before, from } = recorded;
  const revision = input.recipeRevisionId ?? from;
  const moved = revision !== from;
  const asked = yield* askedProcess(located, input.process, recorded, moved);
  const fromRecipe = from === null ? undefined : yield* UnitSpecs.recipeOf(from);
  const toRecipe = moved && revision !== null ? yield* movedTo(located, revision) : null;
  const values = yield* movedValues(located, input, toRecipe);
  const spec = toRecipe === null ? asked : UnitSpecs.specOfRecipe(toRecipe);
  yield* UnitSpecs.fitsMemory(spec ?? before, input.limits ?? unit.limits);
  const edited = editedMounts(unit.config.mounts, input.mounts);
  const mounted = edited?.wanted ?? unit.config.mounts;
  if (toRecipe !== null) yield* requireRecipeMounts(toRecipe.volumes, mounted);
  const resized = input.limits !== undefined && !Equal.equals(input.limits, unit.limits);
  const unprepared = yield* Effect.filter(edited?.wanted ?? [], isUnprepared, { concurrency: 1 });
  return {
    located,
    before,
    from,
    fromRecipe,
    /** The revision's recipe, for a move. */
    toRecipe,
    revision,
    spec,
    values,
    rollback: input.rollback === undefined ? unit.config.rollback : input.rollback,
    mounts: edited === null || edited.attach.length + edited.detach.length === 0 ? null : edited,
    /** The volumes the unit mounts after the edit. */
    mounted: Arr.map(mounted, ({ volumeId }) => volumeId),
    unprepared,
    resized,
    /** Sent again, unchanged limits are applied where the running container has older ones. */
    liveLimits:
      resized || (input.limits !== undefined && (yield* UnitConfig.limitsBehind(unit.id))),
    /** Whether an operation has to pin its image or prepare volumes first. */
    staged: spec !== null || unprepared.length > 0,
  };
});
export type EditPlan = Effect.Success<ReturnType<typeof planEdit>>;

/** Each sent key's variable revision when the move was asked for, or `null` where it had none. */
export const Basis = Schema.Record(Schema.String, Schema.NullOr(Schema.Int));
const RevisionRow = Schema.Struct({ key: Schema.String, revision: Schema.Int });

export const basisOf = Effect.fn("UnitEdits.basisOf")(function* (
  unit: Ids.UnitId,
  keys: ReadonlyArray<string>,
) {
  if (keys.length === 0) return {};
  const sql = yield* ReadSql;
  const rows = yield* sql`SELECT key, revision FROM variable WHERE unit_id = ${unit}`.pipe(
    Rows.all(RevisionRow),
  );
  const held = new Map(Arr.map(rows, ({ key, revision }) => [key, revision]));
  return Record.fromEntries(Arr.map(keys, (key) => [key, held.get(key) ?? null]));
});

/** Refuses a move when a value it would replace was saved, added or removed since `basis`. */
export const refuseSavedMeanwhile = Effect.fn("UnitEdits.refuseSavedMeanwhile")(function* (
  unit: Ids.UnitId,
  basis: typeof Basis.Type,
) {
  const now = yield* basisOf(unit, Record.keys(basis));
  const changed = Record.keys(basis).find((key) => now[key] !== basis[key]);
  if (changed === undefined) return;
  return yield* Conflict.make({
    code: "stale_revision",
    detail: `${changed} changed since the move was asked for. Check it, then move again.`,
  });
});

const OwnRow = Schema.Struct({
  key: Schema.String,
  kind: Schema.String,
  value: Schema.NullOr(Schema.String),
});

/** Writes the files and variables of the revision a server moves to. */
const writeMove = Effect.fn("UnitEdits.writeMove")(function* (
  { located, fromRecipe }: EditPlan,
  recipe: Recipe,
  { secrets, values }: Applying,
  now: number,
) {
  const sql = yield* WriteSql;
  const { unit, organisationId } = located;
  const files = yield* UnitSpecs.recipeFiles(unit.id, recipe, fromRecipe);
  yield* writeFiles(files, now);
  for (const variable of values) yield* writeVariable({ kind: "unit", id: unit.id }, variable);
  const own = yield* sql`SELECT key, kind, value FROM variable WHERE unit_id = ${unit.id}`.pipe(
    Rows.all(OwnRow),
  );
  const turnedSecret: Array<{ key: string; value: string; secret: true }> = [];
  const kept: Array<string> = [];
  for (const { key, kind, value } of own) {
    if (kind === "value" && UnitSpecs.leftToRecipe(recipe, key, value)) {
      yield* sql`DELETE FROM variable WHERE unit_id = ${unit.id} AND key = ${key}`;
      continue;
    }
    kept.push(key);
    if (kind === "value" && value !== null && variableOf(recipe, key)?.secret === true) {
      turnedSecret.push({ key, value, secret: true });
    }
  }
  const defaults = yield* UnitSpecs.defaultsOf(recipe, unit.projectId, kept, true);
  const sealed = yield* UnitSpecs.sealAll(secrets, organisationId, [...defaults, ...turnedSecret]);
  for (const variable of sealed) yield* writeVariable({ kind: "unit", id: unit.id }, variable);
  yield* UnitSpecs.refuseMisfit(unit.id, recipe, MOVE_ADVICE);
});

const writeEditedMounts = Effect.fn("UnitEdits.writeEditedMounts")(function* (
  { located: { unit }, toRecipe, fromRecipe, mounts }: EditPlan,
  spec: UnitSpecs.AskedSpec | null,
  now: number,
) {
  if (mounts === null) return [];
  if (spec === null) {
    return yield* invalid(`${unit.id} has no process to mount volumes for yet.`);
  }
  const declared = (toRecipe ?? fromRecipe)?.volumes ?? [];
  yield* requireRecipeMounts(declared, mounts.wanted);
  for (const { volumeId } of mounts.attach) yield* projectVolume(unit.projectId, volumeId);
  const attach = Arr.map(mounts.attach, (mount) => ({
    ...mount,
    shareGroupGid: UnitSpecs.declaredShareGroup(declared, mount.target),
  }));
  return yield* writeMounts({ attach, detach: mounts.detach }, spec.user ?? null, now);
});

const RevisionNumber = Schema.Struct({ number: Schema.Int });

const revisionNumber = (id: Ids.RecipeRevisionId | null) =>
  ReadSql.use((sql) =>
    sql`SELECT number FROM recipe_revision WHERE id = ${id}`.pipe(
      Rows.oneOption(RevisionNumber),
      Effect.map((row) => Option.getOrUndefined(row)?.number),
    ),
  );

/**
 * What an edit changed, for history: names, limits and revisions as they were and are, and only
 * that the rest changed. Activity is read without `settings.read`: no image, and never a value.
 */
const changesOf = Effect.fn("UnitEdits.changesOf")(function* (
  { located: { unit }, before, from, toRecipe, revision, spec, mounts }: EditPlan,
  {
    name = unit.name,
    limits = unit.limits,
    startsAfter = unit.startsAfter,
    rollback = unit.config.rollback,
  }: Catalog.UnitUpdate,
  image: string | undefined,
) {
  const moved = toRecipe !== null;
  const detail: Record<string, string | number | true | undefined> = {
    ...(name === unit.name ? {} : { name, wasName: unit.name }),
    ...(limits.cpuMillis === unit.limits.cpuMillis
      ? {}
      : { cpuMillis: limits.cpuMillis, wasCpuMillis: unit.limits.cpuMillis }),
    ...(limits.memoryMiB === unit.limits.memoryMiB
      ? {}
      : { memoryMiB: limits.memoryMiB, wasMemoryMiB: unit.limits.memoryMiB }),
    ...(limits.pidsLimit === unit.limits.pidsLimit
      ? {}
      : { pidsLimit: limits.pidsLimit, wasPidsLimit: unit.limits.pidsLimit }),
    revision: moved ? yield* revisionNumber(revision) : undefined,
    wasRevision: moved ? yield* revisionNumber(from) : undefined,
    // A move brings its revision's process: the revision says it.
    process: spec !== null && !moved ? true : undefined,
    image: spec !== null && before !== null && image !== before.image ? true : undefined,
    startOrder: sameUnits(startsAfter, unit.startsAfter) ? undefined : true,
    mounts: mounts === null ? undefined : true,
    rollback: Equal.equals(rollback, unit.config.rollback)
      ? undefined
      : rollback === null
        ? "off"
        : unit.config.rollback === null
          ? "on"
          : "edited",
  };
  return Record.filter(detail, Predicate.isNotUndefined);
});

export const applyEdit = Effect.fn("UnitEdits.applyEdit")(function* (
  plan: EditPlan,
  input: Catalog.UnitUpdate,
  applying: Applying,
) {
  const now = yield* Clock.currentTimeMillis;
  const { located, toRecipe } = plan;
  const { unit, organisationId } = located;
  const unitId = unit.id;
  const { pinned, operationId, actor } = applying;
  const changed = yield* updateRecord(
    applying.sees,
    located,
    Struct.pick(input, ["name", "revision", "limits", "startsAfter", "rollback"]),
    plan.spec !== null || plan.mounts !== null,
  );
  if (!changed) return [];
  if (input.limits !== undefined && plan.resized) {
    yield* BudgetUsage.admitGrowth(unitId, input.limits, unit.limits);
  }
  if (toRecipe !== null && unit.recipeId !== null) {
    yield* refuseUnallowedRecipe(organisationId, unit.recipeId);
  }
  if (plan.spec !== null && unit.recipeId === null) yield* refuseCustomProcess(organisationId);
  const spec = pinned?.spec ?? plan.spec ?? plan.before;
  const written = yield* mutateInTx(
    unitId,
    Effect.gen(function* () {
      if (toRecipe !== null) yield* writeMove(plan, toRecipe, applying, now);
      if (pinned !== null) {
        yield* writeDesired({ unitId, recipeRevisionId: plan.revision, ...pinned, now });
      }
      const mounted = yield* writeEditedMounts(plan, spec, now);
      const user = pinned?.spec.user ?? plan.spec?.user;
      const adopted = user === undefined ? [] : yield* settleOwnership(unitId, user, now);
      yield* refuseSharedPlaces(unitId);
      return [...mounted, ...adopted];
    }),
  ).pipe(
    Effect.catchTags({ NestedMountInvalid: mountRefusal, VolumeOwnershipConflict: mountRefusal }),
  );
  const updated = yield* fetchUnit(unitId);
  const settled = input.startsAfter === undefined ? [] : yield* Alerts.settleWaits(now);
  const detail = yield* changesOf(plan, input, spec?.image);
  const entry = { unitId, actor, verb: "unit.updated", detail, at: now, operationId } as const;
  const filed = yield* appendHistory(entry);
  const events: ReadonlyArray<Events.EventDraft> = [
    resourceChanged({
      scope: Access.unitScope(unitId),
      resourceId: unitId,
      revision: updated.unit.revision,
      kind: "unit",
      now,
    }),
    ...written,
    ...settled,
    filed,
  ];
  return events;
});

/** Redacts the secret files an edit let go of. One the host refuses now is the watcher's to do. */
export const redactDropped = (
  files: ManagedFiles["Service"],
  unitId: Ids.UnitId,
  operationId: Ids.OperationId | null,
) => {
  const stayed = (error: unknown) => Effect.logWarning("a dropped managed file stayed", error);
  return files
    .redactDropped(unitId, operationId)
    .pipe(Effect.catchTags({ HostFsError: stayed, SymlinkRefused: stayed }));
};
