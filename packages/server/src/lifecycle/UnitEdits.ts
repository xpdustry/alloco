/**
 * Two-phase unit configuration editing (`planEdit` + `applyEdit`).
 * Multi-step edits (pinning an image or preparing volumes) re-plan inside the final commit
 * transaction so the written plan always matches current state.
 */
import { Access, Catalog, type Events, Ids } from "@alloco/contract";
import {
  type Recipe,
  variableOf,
  type Volume as RecipeVolume,
} from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Struct from "effect/Struct";

import { refuseCustomProcess, refuseUnallowedRecipe } from "#access/Organisations.ts";
import { checkedBy } from "#catalog/RecipeRevisions.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { fetchUnit, type Located, processInput, sameProcess } from "#catalog/UnitRows.ts";
import {
  type RecordUpdate,
  sameUnits,
  type Sees,
  staleUnit,
  updateRecord,
} from "#catalog/Units.ts";
import { resourceChanged } from "#events/Drafts.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { placesOf, recordRedactions, refuseSharedPlaces } from "#storage/ManagedFiles.ts";
import { settleOwnership } from "#storage/VolumeMounts.ts";
import { isPrepared } from "#storage/VolumeProvisioner.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";
import type { Secrets } from "#store/Secrets.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { appendHistory } from "./reconciler/ReconcileRows.ts";
import { writeDesired } from "./UnitContainers.ts";
import {
  type AskedSpec,
  askedSpec,
  declaredShareGroup,
  defaultsOf,
  projectKeys,
  invalid,
  mountsOf,
  movedLayer,
  movedRecipeFiles,
  type MovedValue,
  movedValuesOf,
  recipeIdOf,
  recipeOf,
  recordedProcess,
  refuseMisfit,
  refuseRecipeMisfit,
  fitsMemory,
  sealAll,
  specOfProcess,
  type StoredVariable,
  specOfRecipe,
  startable,
} from "./UnitSpecs.ts";
import { writeFiles, writeMounts, writeVariable } from "./UnitWrites.ts";

export interface WantedMount {
  readonly volumeId: Ids.VolumeId;
  readonly target: string;
  readonly readOnly: boolean;
}

interface EditedMounts {
  readonly wanted: ReadonlyArray<WantedMount>;
  readonly attach: ReadonlyArray<WantedMount>;
  readonly detach: ReadonlyArray<Ids.VolumeId>;
}

export interface EditPlan {
  readonly located: Located;
  readonly before: ContainerSpec.UnitSpec | null;
  readonly fromRecipe: Recipe | undefined;
  readonly toRecipe: Recipe | undefined;
  readonly moved: boolean;
  /** The revision it ran before the edit, if it runs a recipe. */
  readonly from: Ids.RecipeRevisionId | null;
  readonly spec: Option.Option<AskedSpec>;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
  /** What `values` sets on the server's own variables with a move. */
  readonly values: ReadonlyArray<MovedValue>;
  readonly mounts: EditedMounts | null;
  readonly unprepared: ReadonlyArray<WantedMount>;
  readonly liveLimits: boolean;
}

export interface Pinned {
  readonly spec: ContainerSpec.UnitSpec;
  readonly imageDigest: string;
}

/** Who an edit is filed under in history, and the operation that saved it, if one did. */
export interface FiledAs {
  readonly actor: string;
  readonly operationId: Ids.OperationId | null;
}

export interface Applying {
  readonly sees: Sees;
  readonly filedAs: FiledAs;
  readonly secrets: Secrets["Service"];
  /** `null` during pre-step dry-run validation before the image is pinned. */
  readonly pinned: Pinned | null;
  /** The plan's `values`, sealed before the move reached the journal. */
  readonly values: ReadonlyArray<StoredVariable>;
}

/** What a sealed value tells a plan: a secret's plaintext is no longer known. */
const asMoved = (variable: StoredVariable): MovedValue =>
  variable.kind === "value"
    ? { key: variable.key, kind: "value", value: variable.value }
    : { key: variable.key, kind: "secret" };

export const mountRefusal = (refused: { readonly message: string }) =>
  Effect.fail(Invalid.make({ code: "invalid_volume", detail: refused.message }));

export const requireRecipeMounts = (
  declared: ReadonlyArray<RecipeVolume>,
  mounts: ReadonlyArray<{ readonly target: string }>,
) => {
  const missing = Arr.findFirst(
    declared,
    (volume) => !Arr.some(mounts, (mount) => mount.target === volume.target),
  );
  return Option.isSome(missing)
    ? Effect.fail(
        invalid(
          `The recipe's ${missing.value.name} volume needs a mount at ${missing.value.target}.`,
        ),
      )
    : Effect.void;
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
  return volume;
});

export const sameLimits = (a: Catalog.UnitLimits, b: Catalog.UnitLimits) =>
  a.cpuMillis === b.cpuMillis && a.memoryMiB === b.memoryMiB && a.pidsLimit === b.pidsLimit;

const movedTo = Effect.fn("UnitEdits.movedTo")(function* (
  located: Located,
  revision: Ids.RecipeRevisionId,
) {
  const recipeId = yield* recipeIdOf(revision);
  if (recipeId !== located.unit.recipeId) {
    return yield* invalid("A server moves only to another revision of its own recipe.");
  }
  const recipe = yield* recipeOf(revision);
  yield* refuseRecipeMisfit(recipe, located.unit.kind, true);
  return recipe;
});

/** `patch` merged one level deep over the saved process; a `null` it names reads as left out. */
const patched = (
  before: ContainerSpec.UnitSpec | null,
  patch: Catalog.ProcessPatch,
): Catalog.ProcessInput => {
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

/**
 * The process an edit asks for, or `null` when it asks for the one saved. A recipe server whose
 * spec names no readiness is shown the check its recipe gives it (`RecipeRevisions.checkedBy`):
 * that check and the `running` its spec reads as both name what is saved.
 */
const askedProcess = Effect.fn("UnitEdits.askedProcess")(function* (
  input: Catalog.UnitUpdate,
  before: ContainerSpec.UnitSpec | null,
  from: Ids.RecipeRevisionId | null,
  fromRecipe: boolean,
) {
  if (input.process === undefined) return null;
  const process = patched(before, input.process);
  if (before !== null) {
    const asked = askedSpec(process);
    const readiness = yield* checkedBy({ readiness: before.readiness, recipeRevisionId: from });
    if (sameProcess(before, asked) || sameProcess({ ...before, readiness }, asked)) return null;
  }
  if (fromRecipe) {
    return yield* invalid(
      "A server made from a recipe runs its recipe's process: move it to another revision of its recipe instead.",
    );
  }
  return process;
});

const editedMounts = Effect.fn("UnitEdits.editedMounts")(function* (
  located: Located,
  input: Catalog.UnitUpdate,
) {
  if (input.mounts === undefined) return null;
  const wanted = Arr.map(input.mounts, (mount): WantedMount => ({
    volumeId: mount.volumeId,
    target: mount.target,
    readOnly: mount.readOnly ?? false,
  }));
  const current = yield* mountsOf(located.unit.id);
  const same = (row: (typeof current)[number], mount: WantedMount) =>
    row.volume_id === mount.volumeId &&
    row.target === mount.target &&
    (row.read_only === 1) === mount.readOnly;
  const attach = Arr.filter(wanted, (mount) => !Arr.some(current, (row) => same(row, mount)));
  const detach = Arr.filter(current, (row) => !Arr.some(wanted, (mount) => same(row, mount)));
  return { wanted, attach, detach: Arr.map(detach, (row) => row.volume_id) };
});

const unpreparedOf = (mounts: ReadonlyArray<WantedMount>) =>
  Effect.filter(
    mounts,
    (mount) =>
      Effect.map(fetchVolume(mount.volumeId), (volume) => {
        const preparation = volume.allocation?.preparation;
        return preparation === undefined || !isPrepared(preparation);
      }),
    { concurrency: 1 },
  );

/**
 * The revision a server moves to and the values it sets with the move: asked (`given`) or, once
 * journaled, `sealed`. Refuses a revision its variables would not fit afterwards.
 */
const movedWith = Effect.fn("UnitEdits.movedWith")(function* (
  located: Located,
  target: Ids.RecipeRevisionId,
  given: Catalog.UnitUpdate["values"],
  sealed: ReadonlyArray<StoredVariable> | undefined,
) {
  const toRecipe = yield* movedTo(located, target);
  const values =
    sealed === undefined ? yield* movedValuesOf(toRecipe, given) : Arr.map(sealed, asMoved);
  yield* refuseMisfit(
    located.unit.id,
    toRecipe,
    { own: movedLayer(values), writesDefaults: true },
    " Send its value with the move, or change it in the server's variables first.",
  );
  return { toRecipe, values };
});

/**
 * Values sent without a move. With the revision the server is already set to they have no move to
 * go with, and a retry of a move saved since is told the server changed, as any stale edit is.
 */
const unmovedValues = Effect.fn("UnitEdits.unmovedValues")(function* (
  located: Located,
  input: Catalog.UnitUpdate,
) {
  const sent = Object.keys(input.values ?? {}).length > 0;
  if (!sent || input.recipeRevisionId === undefined) {
    return yield* movedValuesOf(undefined, input.values);
  }
  if (input.revision !== located.unit.revision) {
    return yield* staleUnit(located.unit, input.revision);
  }
  return yield* invalid(
    "The server is already set to this revision, so the values have no move to go with. Change them in its variables.",
  );
});

/**
 * Plans `input` against the server as it stands. `sealed` are its values once sealed: a step that
 * saves a journaled move has those, never `input.values`.
 */
export const planEdit = Effect.fn("UnitEdits.planEdit")(function* (
  located: Located,
  input: Catalog.UnitUpdate,
  sealed?: ReadonlyArray<StoredVariable>,
) {
  const unitId = located.unit.id;
  const { before, from } = yield* recordedProcess(unitId);
  const target = input.recipeRevisionId;
  const moved = target !== undefined && target !== from;
  const asked = yield* askedProcess(
    input,
    before,
    from,
    moved || from !== null || located.unit.recipeId !== null,
  );
  const fromRecipe = from === null ? undefined : yield* recipeOf(from);
  const { toRecipe, values } = moved
    ? yield* movedWith(located, target, input.values, sealed)
    : { toRecipe: fromRecipe, values: yield* unmovedValues(located, input) };
  const process = asked === null ? null : yield* specOfProcess(located.unit.projectId, asked);
  if (process !== null) yield* startable(process);
  const wanted = moved && toRecipe !== undefined ? specOfRecipe(toRecipe) : process;
  yield* fitsMemory(wanted ?? before, input.limits ?? located.unit.limits);
  const edited = yield* editedMounts(located, input);
  if (moved && toRecipe !== undefined) {
    yield* requireRecipeMounts(toRecipe.volumes, edited?.wanted ?? (yield* mountsOf(unitId)));
  }
  const unprepared = edited === null ? [] : yield* unpreparedOf(edited.wanted);
  const unchanged = edited !== null && edited.attach.length === 0 && edited.detach.length === 0;
  // Re-apply limits even if unchanged in DB when the running container still holds older limits.
  const liveLimits =
    input.limits !== undefined &&
    (!sameLimits(input.limits, located.unit.limits) || (yield* UnitConfig.limitsBehind(unitId)));
  const plan: EditPlan = {
    located,
    before,
    fromRecipe,
    toRecipe,
    moved,
    from,
    spec: Option.fromNullishOr(wanted),
    recipeRevisionId: moved ? target : from,
    values,
    mounts: unchanged ? null : edited,
    unprepared,
    liveLimits,
  };
  return plan;
});

export const needsSteps = (plan: EditPlan) =>
  Option.isSome(plan.spec) || plan.unprepared.length > 0;

export const mountedAfter = Effect.fn("UnitEdits.mountedAfter")(function* (plan: EditPlan) {
  if (plan.mounts !== null) return Arr.map(plan.mounts.wanted, (mount) => mount.volumeId);
  const current = yield* mountsOf(plan.located.unit.id);
  return Arr.map(current, (row) => row.volume_id);
});

const writeMovedFiles = Effect.fn("UnitEdits.writeMovedFiles")(function* (
  plan: EditPlan,
  now: number,
) {
  if (!plan.moved || plan.toRecipe === undefined) return;
  const unitId = plan.located.unit.id;
  const moved = yield* movedRecipeFiles(unitId, plan.fromRecipe, plan.toRecipe);
  if (moved.clash !== undefined) {
    return yield* invalid(`${moved.clash} is already the unit's own, managed another way.`);
  }
  yield* writeFiles(unitId, moved.files, now);
});

const OwnRow = Schema.Struct({
  key: Schema.String,
  kind: Schema.String,
  value: Schema.NullOr(Schema.String),
});

const writeMovedDefaults = Effect.fn("UnitEdits.writeMovedDefaults")(function* (
  plan: EditPlan,
  secrets: Secrets["Service"],
  now: number,
) {
  if (!plan.moved) return;
  const sql = yield* SqlClient.SqlClient;
  const { unit, organisationId } = plan.located;
  const own = yield* sql`SELECT key, kind, value FROM variable WHERE unit_id = ${unit.id}`.pipe(
    Rows.all(OwnRow),
  );
  const declaredAs = (key: string) => plan.toRecipe && variableOf(plan.toRecipe, key);
  // As when a server is made, an empty value for a secret the recipe makes up is one left empty.
  const [empty, set] = Arr.partition(own, (row) =>
    row.kind === "value" && row.value === "" && declaredAs(row.key)?.generate !== undefined
      ? Result.succeed(row)
      : Result.fail(row),
  );
  for (const { key } of empty) {
    yield* sql`DELETE FROM variable WHERE unit_id = ${unit.id} AND key = ${key}`;
  }
  const shared = yield* projectKeys(unit.projectId);
  // Neither a default nor a made-up secret where the project sets the key: its value is used.
  const existing = new Set([...Arr.map(set, (row) => row.key), ...shared]);
  const defaults = yield* defaultsOf(plan.toRecipe, [], existing, shared);
  // A value the new revision declares secret keeps working, now sealed like the rest.
  const turnedSecret = Arr.filterMap(set, (row) =>
    row.kind === "value" && row.value !== null && declaredAs(row.key)?.secret === true
      ? Result.succeed({ key: row.key, value: row.value, secret: true })
      : Result.failVoid,
  );
  const sealed = yield* sealAll(secrets, organisationId, [...defaults, ...turnedSecret]);
  for (const variable of sealed) yield* writeVariable(unit.id, variable, now);
});

const writeEditedMounts = Effect.fn("UnitEdits.writeEditedMounts")(function* (
  plan: EditPlan,
  mounts: EditedMounts,
  spec: { readonly user?: ContainerSpec.UnitSpec["user"] | undefined } | null,
  now: number,
) {
  const unit = plan.located.unit;
  if (spec === null) {
    return yield* invalid(`${unit.id} has no process to mount volumes for yet.`);
  }
  const declared = plan.toRecipe?.volumes ?? [];
  yield* requireRecipeMounts(declared, mounts.wanted);
  for (const mount of mounts.attach) yield* projectVolume(unit.projectId, mount.volumeId);
  const attach = Arr.map(mounts.attach, (mount) => ({
    ...mount,
    shareGroupGid: declaredShareGroup(declared, mount.target),
  }));
  return yield* writeMounts(
    unit.id,
    { attach, detach: mounts.detach },
    spec.user ?? null,
    now,
  ).pipe(
    Effect.catchTags({
      NestedMountInvalid: mountRefusal,
      VolumeOwnershipConflict: mountRefusal,
    }),
  );
});

/**
 * Writes the edit plan inside the caller's transaction and returns events to publish.
 * Optimistic revision checking rejects concurrent modifications; dropped secret managed files are
 * recorded for redaction in the same commit.
 */
const RevisionNumber = Schema.Struct({ number: Schema.Int });

const revisionNumber = (id: Ids.RecipeRevisionId | null) =>
  id === null
    ? Effect.succeed(null)
    : SqlClient.SqlClient.use((sql) =>
        sql`SELECT number FROM recipe_revision WHERE id = ${id}`.pipe(
          Rows.oneOption(RevisionNumber),
          Effect.map(Option.match({ onNone: () => null, onSome: (row) => row.number })),
        ),
      );

type Detail = Record<string, string | number | boolean>;

/** Each limit that changed, as it was and as it is: a resize is the one edit that spends budget. */
const limitsDetail = (was: Catalog.UnitLimits, now: Catalog.UnitLimits | undefined): Detail => {
  if (now === undefined) return {};
  const detail: Detail = {};
  for (const key of ["cpuMillis", "memoryMiB", "pidsLimit"] as const) {
    if (was[key] === now[key]) continue;
    detail[key] = now[key];
    detail[`was${key[0]?.toUpperCase() ?? ""}${key.slice(1)}`] = was[key];
  }
  return detail;
};

/**
 * What an edit changed, for history: names, limits and revisions as they were and are, and only
 * that the rest changed. Activity is read without `settings.read`: no image, and never a value.
 */
const changesOf = Effect.fn("UnitEdits.changesOf")(function* (
  plan: EditPlan,
  input: Catalog.UnitUpdate,
  image: string | null,
) {
  const { unit } = plan.located;
  const detail: Detail = limitsDetail(unit.limits, input.limits);
  if (input.name !== undefined && input.name !== unit.name) {
    detail["name"] = input.name;
    detail["wasName"] = unit.name;
  }
  if (plan.moved) {
    const revision = yield* revisionNumber(plan.recipeRevisionId);
    const was = yield* revisionNumber(plan.from);
    if (revision !== null) detail["revision"] = revision;
    if (was !== null) detail["wasRevision"] = was;
  }
  if (Option.isSome(plan.spec)) {
    // A move brings its revision's process: the revision says it.
    if (!plan.moved) detail["process"] = true;
    if (image !== null && plan.before !== null && image !== plan.before.image) {
      detail["image"] = true;
    }
  }
  if (input.startsAfter !== undefined && !sameUnits(input.startsAfter, unit.startsAfter)) {
    detail["startOrder"] = true;
  }
  if (plan.mounts !== null) detail["mounts"] = true;
  return detail;
});

export const applyEdit = Effect.fn("UnitEdits.applyEdit")(function* (
  plan: EditPlan,
  input: Catalog.UnitUpdate,
  applying: Applying,
) {
  const now = yield* Clock.currentTimeMillis;
  const { located } = plan;
  const unitId = located.unit.id;
  const before = yield* placesOf(unitId);
  const record: RecordUpdate = {
    name: input.name,
    revision: input.revision,
    limits: input.limits,
    startsAfter: input.startsAfter,
  };
  const touched = Option.isSome(plan.spec) || plan.mounts !== null;
  const changed = yield* updateRecord(applying.sees, located, record, touched);
  if (!changed) return [];
  if (input.limits !== undefined && !sameLimits(input.limits, located.unit.limits)) {
    yield* BudgetUsage.admitGrowth(unitId, input.limits, located.unit.limits);
  }
  if (plan.moved && located.unit.recipeId !== null) {
    yield* refuseUnallowedRecipe(located.organisationId, located.unit.recipeId);
  }
  if (Option.isSome(plan.spec) && located.unit.recipeId === null) {
    yield* refuseCustomProcess(located.organisationId);
  }
  yield* writeMovedFiles(plan, now);
  if (plan.moved) {
    for (const variable of applying.values) yield* writeVariable(unitId, variable, now);
  }
  yield* writeMovedDefaults(plan, applying.secrets, now);
  const { pinned } = applying;
  if (pinned !== null) {
    yield* writeDesired({
      unitId,
      recipeRevisionId: plan.recipeRevisionId,
      imageDigest: pinned.imageDigest,
      spec: pinned.spec,
      specId: yield* Ids.make("spc"),
      now,
    });
  }
  const spec = pinned?.spec ?? Option.getOrNull(plan.spec) ?? plan.before;
  const written =
    plan.mounts === null ? { events: [] } : yield* writeEditedMounts(plan, plan.mounts, spec, now);
  const user = pinned?.spec.user ?? Option.getOrUndefined(plan.spec)?.user;
  const adopted =
    user === undefined
      ? []
      : yield* settleOwnership(unitId, user, now).pipe(
          Effect.catchTags({ VolumeOwnershipConflict: mountRefusal }),
        );
  yield* refuseSharedPlaces(unitId);
  yield* recordRedactions(unitId, before);
  const updated = yield* fetchUnit(unitId);
  const settled = input.startsAfter === undefined ? [] : yield* Alerts.settleWaits(now);
  const filed = yield* appendHistory({
    unitId,
    actor: applying.filedAs.actor,
    verb: "unit.updated",
    detail: yield* changesOf(plan, input, spec?.image ?? null),
    at: now,
    operationId: applying.filedAs.operationId,
  });
  const events: ReadonlyArray<Events.EventDraft> = [
    resourceChanged({
      scope: Access.unitScope(unitId),
      resourceId: unitId,
      revision: updated.unit.revision,
      kind: "unit",
      now,
    }),
    ...written.events,
    ...adopted,
    ...settled,
    filed,
  ];
  return events;
});
