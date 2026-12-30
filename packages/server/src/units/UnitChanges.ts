/** What people and tokens change of a unit: make it, edit it, delete it, run its recipe, deploy. */
import { Access, Catalog, Ids } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { Authorizer, type Check } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { backupSteps, refuseIfDestinationGone } from "#backups/BackupPlans.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { callerSees, refuseDependants, staleUnit } from "#catalog/Units.ts";
import type { StoredVariable } from "#catalog/Variables.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Locks from "#ops/Locks.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { type RecipePhase, RECIPE_STEPS } from "#recipes/RecipeSteps.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { DEFAULT_VOLUMES_DIR, requireComplete } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as UnitCreation from "./UnitCreation.ts";
import * as UnitDeploys from "./UnitDeploys.ts";
import * as UnitEdits from "./UnitEdits.ts";
import * as UnitSpecs from "./UnitSpecs.ts";
import { invalid } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";
import * as Submissions from "./UnitSubmissions.ts";
import { when } from "./UnitSubmissions.ts";

export interface Options {
  /** alloco's own pinned image, for volume preparation, recipe steps and image-user lookups. */
  readonly workerImage: string;
  /** The parent directory for volumes created with a new server. */
  readonly volumesDir?: string | undefined;
}

type Steps = ReadonlyArray<StepDefinitions.StepDefinition>;

class CheckedOnly extends Schema.TaggedError<CheckedOnly>()("CheckedOnly", {}) {}

/** Runs `write` in the caller's transaction for its refusals, and rolls back what it wrote. */
const checkOnly = <E, R>(write: Effect.Effect<unknown, E, R>) =>
  WriteSql.use((sql) =>
    sql.withTransaction(Effect.andThen(write, Effect.fail(CheckedOnly.make()))),
  ).pipe(Effect.catchIf(Schema.is(CheckedOnly), () => Effect.void));

const DigestRow = Schema.Struct({ digest: Schema.String });

/** The values as a repeat compares them: a secret by its digest, so no plaintext is hashed. */
const comparable = (values: ReadonlyArray<StoredVariable>) =>
  Effect.forEach(
    values,
    (value) =>
      value.kind === "value"
        ? Effect.succeed([value.key, value.value] as const)
        : ReadSql.use((sql) =>
            sql`SELECT digest FROM secret_version WHERE id = ${value.secretVersionId}`.pipe(
              Rows.one(DigestRow),
              Effect.map(({ digest }) => [value.key, digest] as const),
            ),
          ),
    { concurrency: 1 },
  ).pipe(Effect.map((pairs) => Object.fromEntries(pairs)));

/** Whether any of `keys` is a secret of the unit's own. */
const holdsSecret = Effect.fn("UnitChanges.holdsSecret")(function* (
  unit: Ids.UnitId,
  keys: ReadonlyArray<string>,
) {
  const sql = yield* ReadSql;
  const held = yield* sql`
    SELECT count(*) AS count FROM variable
    WHERE unit_id = ${unit} AND kind = 'secret' AND ${sql.in("key", keys)}
  `.pipe(Rows.count);
  return held > 0;
});

const refuseReadOnlyWipe = Effect.fnUntraced(function* (
  recipe: Recipe,
  mounts: ReadonlyArray<UnitSpecs.UnitMount>,
) {
  for (const { volume } of recipe.wipe) {
    const target = recipe.volumes.find(({ name }) => name === volume)?.target;
    if (mounts.some((mount) => mount.target === target && mount.readOnly)) {
      return yield* invalid(`The wipe set's ${volume} volume is mounted read-only.`);
    }
  }
});

const make = Effect.fn("UnitChanges.make")(function* (options: Options) {
  const { workerImage, volumesDir = DEFAULT_VOLUMES_DIR } = options;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const managedFiles = yield* ManagedFiles;
  const { submit, save } = yield* Submissions.make;
  const create = yield* UnitCreation.make({ volumesDir, workerImage });
  const deploys = yield* UnitDeploys.make({ workerImage });

  const checksOf = Effect.fn("UnitChanges.checksOf")(function* ({
    located: { unit },
    ...plan
  }: UnitEdits.EditPlan) {
    const settings = { scope: Access.unitScope(unit.id) };
    const keys = Arr.map(plan.values, ({ key }) => key);
    const setsSecret =
      plan.values.some(({ secret }) => secret) || (yield* holdsSecret(unit.id, keys));
    // From then on each deploy backs its volumes up, which pauses all that write to them.
    const turnsOn = plan.rollback?.backups === true && unit.config.rollback?.backups !== true;
    const mounts = turnsOn
      ? (plan.mounts?.wanted ?? unit.config.mounts)
      : plan.rollback?.backups === true
        ? (plan.mounts?.attach ?? [])
        : [];
    const backedUp = mounts.filter(({ readOnly }) => !readOnly).map(({ volumeId }) => volumeId);
    const writers = yield* Submissions.otherWriters(unit.id, backedUp);
    const touched = Arr.dedupe([
      ...Arr.map(plan.mounts?.attach ?? [], ({ volumeId }) => volumeId),
      ...(plan.mounts?.detach ?? []),
    ]);
    const checks: ReadonlyArray<Check> = [
      ...when(plan.resized, [{ action: "unit.resize" as const, targets: { unit: unit.id } }]),
      ...when(plan.toRecipe !== null, [
        { action: "config.write" as const, targets: settings },
        // Another revision is another version of what runs: an update, as running one is.
        { action: "power.update" as const, targets: { unit: unit.id } },
      ]),
      ...when(setsSecret, [{ action: "secret.write" as const, targets: settings }]),
      ...when(plan.spec !== null && unit.recipeId === null, [
        { action: "unit.custom" as const, targets: { project: unit.projectId } },
      ]),
      ...Arr.map(backedUp, (volume) => ({
        action: "backup.create" as const,
        targets: { volume },
      })),
      ...Arr.map(writers, (writer) => ({
        action: "power.restart" as const,
        targets: { unit: writer },
      })),
      ...Arr.map(touched, (volume) => ({ action: "volume.update" as const, targets: { volume } })),
    ];
    return { checks, touched };
  });

  /**
   * Seals the secrets a move sets in a commit of their own, so that no plaintext reaches the
   * journal. The store purges those of a refused move, as nothing refers to them.
   */
  const sealedValues = Effect.fn("UnitChanges.sealedValues")(function* (
    principal: PrincipalLoader.Principal,
    { values, located: { unit, organisationId } }: UnitEdits.EditPlan,
    additionalChecks: ReadonlyArray<Check>,
  ) {
    if (values.length === 0) return [];
    const sealed = UnitSpecs.sealAll(secrets, organisationId, values);
    return yield* authorizer.run(
      principal,
      "unit.update",
      { unit: unit.id },
      () => Effect.map(sealed, (result) => ({ result, events: [] })),
      { additionalChecks },
    );
  });

  /**
   * Edits a server at the revision the caller read. One that needs no image or volume made ready
   * is saved by the request itself. For any other an operation does that first, then saves the
   * whole edit in one commit: until then nothing of it is saved, but the request checks it whole.
   */
  const update = Effect.fn("UnitChanges.update")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Catalog.UnitUpdate,
    ready: Submissions.Ready = () => Effect.void,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    const plan = yield* readDb.read(UnitEdits.planEdit(located, input));
    const sentKeys = Arr.map(plan.values, ({ key }) => key);
    const basis = yield* readDb.read(UnitEdits.basisOf(unitId, sentKeys));
    const { checks, touched } = yield* readDb.read(checksOf(plan));
    const values = yield* sealedValues(principal, plan, checks);
    const request = Struct.omit(input, ["values"]);
    const sent = values.length === 0 ? {} : { values: yield* readDb.read(comparable(values)) };
    const { staged, unprepared, spec } = plan;
    const volumeLocks = Arr.map(
      Arr.dedupe([
        ...when(plan.mounts !== null, plan.mounted),
        ...touched,
        ...Arr.map(unprepared, ({ volumeId }) => volumeId),
      ]),
      Locks.volumeLock,
    );
    const isGame = located.unit.kind === "game";
    const pinnedBy = spec === null ? undefined : UNIT_STEPS.resolve;
    const steps: Steps = [
      ...when<StepDefinitions.StepDefinition>(staged, [
        { tag: UNIT_STEPS.resolve, input: { unitId, spec, workerImage, volumes: plan.mounted } },
        ...Submissions.prepareAll(unitId, unprepared, isGame, workerImage, pinnedBy),
        { tag: UNIT_STEPS.commitEdit, input: { unitId, request, values, basis } },
      ]),
      ...when(plan.liveLimits, [{ tag: UNIT_STEPS.limits, input: { unitId } }]),
    ];
    const write = Effect.fn("UnitChanges.write")(function* (operationId: Ids.OperationId | null) {
      const current = yield* fetchUnit(unitId);
      // The checks above are for the server as it was read then.
      if (current.unit.revision !== located.unit.revision) {
        return yield* staleUnit(located.unit.revision);
      }
      const fresh = yield* UnitEdits.planEdit(current, request);
      const now = yield* Clock.currentTimeMillis;
      const { actor } = yield* PrincipalLoader.loadSubject(principal, now);
      return yield* UnitEdits.applyEdit(fresh, request, {
        operationId,
        secrets,
        values,
        pinned: null,
        sees: callerSees(principal),
        actor: PrincipalLoader.actorKey(actor),
      });
    });
    const operationId = yield* save(
      principal,
      {
        action: "unit.update",
        kind: "unit.update",
        unitId,
        checks,
        steps,
        targets: { unit: unitId },
        scope: Access.unitScope(unitId),
        request: { ...request, ...sent },
        // One that is saved at once needs its volumes free only while it is.
        locks: [Locks.unitLock(unitId), ...when(staged, volumeLocks)],
        write: (operation) =>
          staged
            ? Effect.as(checkOnly(write(operation)), [])
            : Effect.andThen(Locks.assertUnlocked(volumeLocks), write(operation)),
      },
      ready,
    );
    if (!staged) yield* UnitEdits.redactDropped(managedFiles, unitId, null);
    const { unit } = yield* readDb.read(fetchUnit(unitId), { snapshot: true });
    const change: Catalog.UnitChange = { unit, operationId };
    return change;
  });

  const remove = Effect.fn("UnitChanges.remove")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) {
    const { unit } = yield* readDb.read(fetchUnit(unitId));
    return yield* submit(principal, {
      action: "unit.delete",
      kind: "unit.delete",
      unitId,
      checks: [],
      request: {},
      targets: { unit: unitId },
      scope: Access.projectScope(unit.projectId),
      // Its volumes too: the delete redacts the secrets it had written in them.
      locks: [
        Locks.unitLock(unitId),
        ...Arr.map(unit.config.mounts, ({ volumeId }) => Locks.volumeLock(volumeId)),
      ],
      steps: [{ tag: UNIT_STEPS.delete, input: { unitId } }],
      write: () =>
        fetchUnit(unitId).pipe(
          Effect.flatMap((found) => refuseDependants(found, callerSees(principal))),
          Effect.as([]),
        ),
    });
  });

  /**
   * Install, update or reinstall: on the image its registry has now, with the volumes' other
   * writers stopped, and but for an install, after a safety backup of each writable volume.
   */
  const runRecipe = Effect.fn("UnitChanges.runRecipe")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    phase: RecipePhase,
    ready: Submissions.Ready = () => Effect.void,
  ) {
    const read = Effect.gen(function* () {
      const { unit } = yield* fetchUnit(unitId);
      if (unit.recipeId === null) return yield* invalid(`${unitId} runs no recipe.`);
      const { from } = yield* UnitSpecs.recordedProcess(unitId);
      if (from === null) return yield* invalid(`${unitId} runs no recipe revision yet.`);
      const recipe = yield* UnitSpecs.recipeOf(from);
      const { mounts } = unit.config;
      if (phase === "reinstall") yield* refuseReadOnlyWipe(recipe, mounts);
      const writable = mounts.filter(({ readOnly }) => !readOnly).map(({ volumeId }) => volumeId);
      const writers = yield* Submissions.otherWriters(unitId, writable);
      const backups = yield* Effect.forEach(
        when(phase !== "install", writable),
        (volume) => backupSteps(volume, "safety", workerImage, false),
        { concurrency: 1 },
      );
      return { unit, recipeRevisionId: from, recipe, mounts, writable, writers, backups };
    });
    const plan = yield* readDb.read(read);
    const { unit, recipeRevisionId, recipe, mounts, writable, writers, backups } = plan;
    const revision = { unitId, recipeRevisionId };
    const wipe = { tag: RECIPE_STEPS.wipe, input: revision } as const;
    return yield* submit(
      principal,
      {
        action: "power.update",
        kind: `unit.${phase}`,
        unitId,
        request: { phase },
        targets: { unit: unitId },
        scope: Access.unitScope(unitId),
        checks: [
          ...Arr.map(writers, (other) => ({
            action: "power.restart" as const,
            targets: { unit: other },
          })),
          ...Arr.map(backups, ({ volume }) => ({
            action: "backup.create" as const,
            targets: { volume: volume.id },
          })),
        ],
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(mounts, ({ volumeId }) => Locks.volumeLock(volumeId)),
          ...Arr.map(writers, Locks.unitLock),
        ],
        steps: [
          { tag: RECIPE_STEPS.check, input: revision },
          { tag: UNIT_STEPS.repin, input: { unitId } },
          ...Submissions.prepareAll(unitId, mounts, unit.kind === "game", workerImage),
          ...Submissions.recipeRun({ ...revision, workerImage }, recipe, phase, {
            before: [
              ...Arr.flatMap(backups, ({ steps }) => steps),
              ...when(phase === "reinstall", [wipe]),
            ],
            after: [{ tag: UNIT_STEPS.repinned, input: { unitId } }],
          }),
        ],
        write: Effect.fn("UnitChanges.recheckRun")(function* () {
          yield* requireComplete({ unit: unitId });
          yield* Submissions.refuseNewWriters(unitId, writable, writers);
          for (const { destination } of backups) yield* refuseIfDestinationGone(destination);
          const current = yield* fetchUnit(unitId);
          // Its workers run at the server's limits, which the run's lock holds from the budget.
          yield* BudgetUsage.admitUnit(unitId, current.unit.limits);
          return [];
        }),
      },
      ready,
    );
  });

  return { create, update, remove, runRecipe, ...deploys };
});

export class UnitChanges extends Context.Service<
  UnitChanges,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/units/UnitChanges") {}

export const layer = (options: Options) => Layer.effect(UnitChanges, make(options));
