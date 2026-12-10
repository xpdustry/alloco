/**
 * Two-phase unit configuration editing (`planEdit` + `applyEdit`).
 * Multi-step edits (pinning an image or preparing volumes) re-plan inside the final commit
 * transaction so the written plan always matches current state.
 */
import { Access, Catalog, type Events, Ids } from "@alloco/contract";
import { CpuSet } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Struct from "effect/Struct";

import { refuseCustomProcess, refuseUnallowedRecipe } from "#access/Organisations.ts";
import { checkPins, type HostCores } from "#catalog/NodeCores.ts";
import { checkedBy } from "#catalog/RecipeRevisions.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { fetchUnit, type Located, processInput, sameProcess } from "#catalog/UnitRows.ts";
import { type RecordUpdate, samePins, type Sees, updateRecord } from "#catalog/Units.ts";
import { resourceChanged } from "#events/Drafts.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import type { Recipe, Volume as RecipeVolume } from "#recipe-format/Schema.ts";
import { placesOf, recordRedactions, refuseSharedPlaces } from "#storage/ManagedFiles.ts";
import { settleOwnership } from "#storage/VolumeMounts.ts";
import { isPrepared } from "#storage/VolumeProvisioner.ts";
import { fetchVolume } from "#storage/VolumeRows.ts";
import { Invalid } from "#store/Errors.ts";
import * as Rows from "#store/Rows.ts";
import type { Secrets } from "#store/Secrets.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { appendHistory, setWanted, writeState } from "./reconciler/ReconcileRows.ts";
import { writeDesired } from "./UnitContainers.ts";
import {
  type AskedSpec,
  askedSpec,
  declaredShareGroup,
  defaultsOf,
  invalid,
  mountsOf,
  movedRecipeFiles,
  recipeIdOf,
  recipeOf,
  recordedProcess,
  refuseMisfit,
  fitsMemory,
  sealAll,
  specOfProcess,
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
  readonly spec: Option.Option<AskedSpec>;
  readonly recipeRevisionId: Ids.RecipeRevisionId | null;
  readonly mounts: EditedMounts | null;
  readonly unprepared: ReadonlyArray<WantedMount>;
  readonly liveLimits: boolean;
}

export interface Pinned {
  readonly spec: ContainerSpec.UnitSpec;
  readonly imageDigest: string;
}

export interface Applying {
  readonly sees: Sees;
  readonly secrets: Secrets["Service"];
  /** `null` during pre-step dry-run validation before the image is pinned. */
  readonly pinned: Pinned | null;
  /** Who History names for a change of pinned cores. */
  readonly actor: string;
  readonly cores: HostCores;
}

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

const sameLimits = (a: Catalog.UnitLimits, b: Catalog.UnitLimits) =>
  a.cpuMillis === b.cpuMillis && a.memoryMiB === b.memoryMiB && a.pidsLimit === b.pidsLimit;

const movedTo = Effect.fn("UnitEdits.movedTo")(function* (
  located: Located,
  revision: Ids.RecipeRevisionId,
) {
  if (located.unit.kind !== "game") return yield* invalid("Only a game runs a recipe.");
  const recipeId = yield* recipeIdOf(revision);
  if (recipeId !== located.unit.recipeId) {
    return yield* invalid("A game moves only to another revision of its own recipe.");
  }
  return yield* recipeOf(revision);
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
      "A game runs its recipe's process: move it to another revision of its recipe instead.",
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

export const planEdit = Effect.fn("UnitEdits.planEdit")(function* (
  located: Located,
  input: Catalog.UnitUpdate,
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
  const toRecipe = moved ? yield* movedTo(located, target) : fromRecipe;
  if (moved && toRecipe !== undefined) {
    yield* refuseMisfit(
      unitId,
      toRecipe,
      { writesDefaults: true },
      " Change it in the server's variables first.",
    );
  }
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
    spec: Option.fromNullishOr(wanted),
    recipeRevisionId: moved ? target : from,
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

const writeMovedDefaults = Effect.fn("UnitEdits.writeMovedDefaults")(function* (
  plan: EditPlan,
  secrets: Secrets["Service"],
  now: number,
) {
  if (!plan.moved) return;
  const sql = yield* SqlClient.SqlClient;
  const { unit, organisationId } = plan.located;
  const keys = yield* sql`SELECT key FROM variable WHERE unit_id = ${unit.id}`.pipe(
    Rows.all(Schema.Struct({ key: Schema.String })),
  );
  const defaults = defaultsOf(plan.toRecipe, [], new Set(Arr.map(keys, (row) => row.key)));
  const sealed = yield* sealAll(secrets, organisationId, defaults);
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

/** Refuses pins the node lacks or a CPU limit beyond them; returns whether the pins change. */
const admitPins = Effect.fn("UnitEdits.admitPins")(function* (
  unit: Catalog.Unit,
  pins: Catalog.Unit["cpuPins"],
  limits: Catalog.UnitUpdate["limits"],
  cores: HostCores,
) {
  const repinned = !samePins(pins, unit.cpuPins);
  if (repinned || limits !== undefined) {
    // Pins a node no longer has stay until they change: they keep a limit edit possible.
    // Before the node's cores were ever read, nothing tells which exist: Docker decides at start.
    const offered = yield* cores.usable;
    const ranged = repinned && offered.cores.length > 0;
    yield* checkPins(pins, (limits ?? unit.limits).cpuMillis, { usable: offered.cores }, ranged);
  }
  return repinned;
});

const filePins = (
  unit: Catalog.Unit,
  pins: Catalog.Unit["cpuPins"],
  actor: string,
  at: number,
  released: boolean,
) =>
  appendHistory({
    unitId: unit.id,
    actor,
    verb: "unit.pins.changed",
    detail: {
      from: unit.cpuPins === null ? null : CpuSet.format(unit.cpuPins),
      to: pins === null ? null : CpuSet.format(pins),
      ...(released ? { released: true } : {}),
    },
    at,
  });

/**
 * Ends a halt on pins the node lost once they change: the unit is stopped, and stays stopped
 * until someone starts it, though it was wanted running before.
 */
const releasePinsHalt = Effect.fn("UnitEdits.releasePinsHalt")(function* (
  unit: Catalog.Unit,
  at: number,
) {
  if (unit.observedState !== "halted" || unit.runtime.haltedReason !== "pins_unavailable") {
    return [];
  }
  yield* setWanted(unit.id, "stopped", at);
  return [yield* writeState({ unitId: unit.id, state: "stopped", cause: null, at })];
});

/**
 * Writes the edit plan inside the caller's transaction and returns events to publish.
 * Optimistic revision checking rejects concurrent modifications; dropped secret managed files are
 * recorded for redaction in the same commit.
 */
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
    cpuPins: input.cpuPins,
    startsAfter: input.startsAfter,
  };
  const touched = Option.isSome(plan.spec) || plan.mounts !== null;
  const changed = yield* updateRecord(applying.sees, located, record, touched);
  if (!changed) return [];
  const pins = input.cpuPins === undefined ? located.unit.cpuPins : input.cpuPins;
  const repinned = yield* admitPins(located.unit, pins, input.limits, applying.cores);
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
  const released = repinned ? yield* releasePinsHalt(located.unit, now) : [];
  const updated = yield* fetchUnit(unitId);
  const settled = input.startsAfter === undefined ? [] : yield* Alerts.settleWaits(now);
  const pinsFiled = repinned
    ? [yield* filePins(located.unit, pins, applying.actor, now, released.length > 0)]
    : [];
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
    ...released,
    ...pinsFiled,
  ];
  return events;
});
