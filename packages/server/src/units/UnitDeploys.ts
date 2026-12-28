import {
  type Catalog,
  Access,
  type Builds as Wire,
  type Events,
  Ids,
  OperationSteps,
  type Runtime,
  type Sources,
} from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type Check, Authorizer } from "#access/Authorizer.ts";
import { refuseCustomProcess } from "#access/Organisations.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import { backupSteps, refuseIfDestinationGone } from "#backups/BackupPlans.ts";
import { BuildKit, imageTag } from "#builds/BuildKit.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import { Builds } from "#builds/Builds.ts";
import * as BuildSettings from "#builds/BuildSettings.ts";
import * as BuildSteps from "#builds/BuildSteps.ts";
import { fetchUnit, unitIn } from "#catalog/UnitRows.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Locks from "#ops/Locks.ts";
import * as Repeats from "#ops/OperationRepeats.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { type RecipePhase, RECIPE_STEPS } from "#recipes/RecipeSteps.ts";
import { requireComplete } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import {
  type Ready,
  otherWriters,
  prepareAll,
  recipeRun,
  refuseNewWriters,
} from "./UnitChangePlans.ts";
import type { UnitChangeCommits } from "./UnitChanges.ts";
import * as UnitSources from "./UnitSources.ts";
import { invalid, mountsOf, runningRecipe } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";

interface UnitDeploysDependencies {
  readonly workerImage: string;
  readonly commitOperation: UnitChangeCommits["commitOperation"];
}

const isTenantScope = Schema.is(Access.TenantScope);
const BuildIdRow = Schema.Struct({ id: Ids.BuildId });

/** What `asked` changes, by name. Each build argument counts on its own. */
const partsOf = (asked: Sources.DeploySource | undefined) =>
  asked === undefined
    ? []
    : [
        ...Object.keys(asked),
        ...Object.keys(asked.kind === "git" ? (asked.args ?? {}) : {}).map(
          (name) => `args.${name}`,
        ),
      ];

const REPLACED = {
  outcome: "cancelled",
  error: "A newer deploy replaced this one before it started.",
} as const;

/** The recipe's wipe set; refused if it touches a volume the unit mounts read-only. */
const refuseReadOnlyWipe = (
  recipe: Recipe,
  mounts: ReadonlyArray<{ readonly target: string; readonly read_only: 0 | 1 }>,
) => {
  const blocked = Arr.findFirst(recipe.wipe, (entry) => {
    const target = Arr.findFirst(recipe.volumes, (volume) => volume.name === entry.volume).pipe(
      Option.map((volume) => volume.target),
      Option.getOrNull,
    );
    return Arr.some(mounts, (mount) => mount.target === target && mount.read_only === 1);
  });
  return Option.isSome(blocked)
    ? Effect.fail(invalid(`The wipe set's ${blocked.value.volume} volume is mounted read-only.`))
    : Effect.void;
};

/** Makes `by` the server's latest request: a repeat no longer gets an earlier one, and earlier builds stop waiting. */
const supersede = Effect.fn("UnitDeploys.supersede")(function* (
  unit: Ids.UnitId,
  by: Ids.OperationId,
  now: number,
) {
  const sql = yield* WriteSql;
  yield* sql`
    UPDATE operation SET request_key = NULL
    WHERE scope = ${Access.unitScope(unit)} AND kind = ${OperationSteps.DEPLOY_KIND}
      AND finished_at IS NULL AND id <> ${by}
  `;
  const waiting = yield* sql`
    SELECT b.id FROM operation o JOIN build b ON b.operation_id = o.id
    JOIN operation_step s ON s.operation_id = o.id AND s.tag = ${BuildSteps.specs.turn.tag}
    WHERE o.scope = ${Access.unitScope(unit)} AND o.kind = ${OperationSteps.DEPLOY_KIND}
      AND o.finished_at IS NULL AND o.id <> ${by} AND b.outcome IS NULL AND s.state <> 'done'
  `.pipe(Rows.all(BuildIdRow));
  const events = yield* Effect.forEach(
    waiting,
    ({ id }) => Effect.flatMap(BuildRows.rowOf(id), (row) => BuildRows.finish(row, REPLACED, now)),
    { concurrency: 1 },
  );
  return Arr.flatten(events);
});

export const makeUnitDeploys = Effect.fnUntraced(function* ({
  workerImage,
  commitOperation,
}: UnitDeploysDependencies) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const operationRunner = yield* OperationRunner;
  const builds = yield* Builds;
  const buildKit = yield* BuildKit;

  const viewOf = (unit: Catalog.Unit) =>
    UnitSources.view(unit.id, unit.config?.pinnedRecipeRevisionId ?? null);

  const source = (principal: PrincipalLoader.Principal, unitId: Ids.UnitId) =>
    authorizer.read(principal, (viewer) =>
      viewer.require("config.read", { scope: Access.unitScope(unitId) }).pipe(
        Effect.andThen(fetchUnit(unitId)),
        Effect.flatMap(({ unit }) => viewOf(unit)),
      ),
    );

  const followed = Effect.fn("UnitDeploys.followed")(function* (unitId: Ids.UnitId) {
    const { unit, organisationId } = yield* fetchUnit(unitId);
    const { current, previous, source: held } = yield* viewOf(unit);
    if (unit.recipeId !== null || held?.kind === "recipe") {
      return yield* invalid(
        `${unitId} runs a recipe: update it by moving to another revision of its recipe.`,
      );
    }
    if (current === null) return yield* invalid(`${unitId} runs no image yet.`);
    yield* refuseCustomProcess(organisationId);
    return { projectId: unit.projectId, current, previous, held };
  });

  const buildFor = Effect.fn("UnitDeploys.buildFor")(function* (
    buildId: Ids.BuildId,
    held: Sources.UnitSource | null,
    asked: Sources.DeploySource | undefined,
  ) {
    const { repository, ref, integrationId, ...rest } = {
      ...(held?.kind === "git" ? held : {}),
      ...(asked?.kind === "git" ? asked : {}),
    };
    if (repository === undefined || ref === undefined) {
      return yield* invalid(
        "The Git source of this server's image is not known. Set its repository and ref first.",
      );
    }
    const given = {
      ...Struct.omit(rest, ["kind"]),
      ...(Predicate.isNotNullish(integrationId) ? { integrationId } : {}),
    };
    return { repository, ref, ...given, argsFrom: buildId } satisfies Wire.BuildCreate;
  });

  const deploy = Effect.fn("UnitDeploys.deploy")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Sources.DeployRequest,
  ) {
    const { projectId, current, previous, held } = yield* readDb.read(followed(unitId));
    const { source: asked, undo = false } = input;
    if (asked !== undefined && (asked.kind === "image") !== (current.buildId === null)) {
      return yield* invalid(
        "A deploy cannot switch between a registry image and a Git repository.",
      );
    }
    if (undo && previous === null) {
      return yield* invalid("There is no earlier image to go back to.");
    }
    const checks: ReadonlyArray<Check> =
      asked === undefined
        ? []
        : [
            { action: "unit.update", targets: { unit: unitId } },
            { action: "unit.custom", targets: { project: projectId } },
          ];
    const buildId = yield* Ids.make("bld");
    const build =
      undo || current.buildId === null ? undefined : yield* buildFor(current.buildId, held, asked);
    const target = undo ? previous : null;
    const image = asked?.kind === "image" ? asked.image : current.image;
    const put: Arr.NonEmptyReadonlyArray<StepDefinitions.StepDefinition> = [
      {
        tag: UNIT_STEPS.deploy,
        input: {
          unitId,
          image: target?.image ?? (build === undefined ? image : imageTag(buildId)),
          imageDigest: target?.imageDigest ?? null,
          buildId: build === undefined ? null : buildId,
          given: partsOf(asked),
          undo,
          from: UnitSources.standingOf(current),
          workerImage,
        },
      },
      { tag: UNIT_STEPS.restart, input: { unitId, mode: "resume" } },
    ];
    if (build !== undefined) yield* Effect.ignore(buildKit.usable);
    const limits = yield* readDb.read(BuildSettings.read);
    const operationId = yield* commitOperation(
      principal,
      {
        action: "power.update",
        targets: { unit: unitId },
        // Arguments may be secret, and a repeat is told by a hash that is stored.
        request: asked?.kind === "git" && asked.args !== undefined ? buildId : input,
        kind: OperationSteps.DEPLOY_KIND,
        unitId,
        scope: Access.unitScope(unitId),
        checks,
        locks: [],
        steps:
          build === undefined
            ? put
            : [
                { tag: BuildSteps.specs.turn.tag, input: { buildId } },
                ...BuildSteps.stepsOf(buildId, limits),
                ...put,
              ],
        input: { undo },
        write: Effect.fn("UnitDeploys.write")(function* (operation) {
          if (operation === null) return [];
          const at = yield* Clock.currentTimeMillis;
          const replaced = yield* supersede(unitId, operation, at);
          if (build === undefined) return replaced;
          const { actor } = yield* PrincipalLoader.loadSubject(principal, at);
          yield* builds.record(projectId, build, buildId)(actor, operation);
          return [...replaced, BuildRows.changed({ id: buildId, project_id: projectId }, at)];
        }),
      },
      // The API already refuses this while the engine is down.
      () => Effect.void,
    );
    const started = yield* readDb.read(BuildRows.selectRows({ operation: operationId }));
    const result: Sources.DeployResult = {
      unitId,
      operationId,
      buildId: Option.getOrNull(Option.map(Arr.head(started), (row) => row.id)),
    };
    return result;
  });

  /** Stops a deploy that is not on the server yet. */
  const cancelDeploy = Effect.fn("UnitDeploys.cancelDeploy")(function* (
    principal: PrincipalLoader.Principal,
    operation: Pick<Runtime.Operation, "id" | "scope" | "state">,
  ) {
    const { scope } = operation;
    if (!isTenantScope(scope)) return yield* NotFound.make({ resource: operation.id });
    const unitId = yield* unitIn(scope);
    // Nothing drives it any more, so nothing would see a request to cancel.
    if (operation.state === "needs_attention") {
      yield* operationRunner.recover(principal, operation.id, "abandon");
      return;
    }
    yield* authorizer.run(principal, "power.update", { unit: unitId }, () =>
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const at = yield* Clock.currentTimeMillis;
        const asked = yield* sql`
          UPDATE build SET cancel_requested_at = coalesce(cancel_requested_at, ${at})
          WHERE operation_id = ${operation.id} AND EXISTS (
            SELECT 1 FROM operation_step s
            JOIN operation o ON o.id = s.operation_id AND o.finished_at IS NULL
            WHERE o.id = ${operation.id} AND s.tag = ${UNIT_STEPS.deploy} AND s.state <> 'done'
              AND json_extract(s.checkpoint_json, '$.state.saved') IS NULL
          )
          RETURNING id
        `.pipe(Rows.all(BuildIdRow));
        yield* Repeats.forget(operation.id);
        const [build] = asked;
        if (build === undefined) {
          return yield* Conflict.make({
            code: "operation_not_stoppable",
            detail: "This deploy has no build left to stop, or its image is already on the server.",
          });
        }
        const row = yield* BuildRows.rowOf(build.id);
        return { result: undefined, events: [BuildRows.changed(row, at)] };
      }),
    );
  });

  /**
   * Install, update or reinstall: checks the values the run hands its workers, asks the registry
   * for the server's image again, prepares the unit's volumes, stops their writers, takes a
   * verified safety backup of each writable volume (except on install), and wipes the wipe set on
   * a reinstall. The server restarts on the image found.
   */
  const runRecipe = Effect.fn("UnitChanges.runRecipe")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    phase: RecipePhase,
    ready: Ready = () => Effect.void,
  ) {
    const plan = yield* readDb.read(
      Effect.gen(function* () {
        const located = yield* fetchUnit(unitId);
        const { revision, recipe } = yield* runningRecipe(located.unit.id, located.unit.recipeId);
        const mounts = yield* mountsOf(unitId);
        if (phase === "reinstall") yield* refuseReadOnlyWipe(recipe, mounts);
        const writable = Arr.map(
          Arr.filter(mounts, (mount) => mount.read_only === 0),
          (mount) => mount.volume_id,
        );
        const writers = yield* otherWriters(unitId, writable);
        const backups =
          phase === "install"
            ? []
            : yield* Effect.forEach(
                writable,
                (volume) => backupSteps(volume, "safety", workerImage, false),
                {
                  concurrency: 1,
                },
              );
        return { located, revision, recipe, mounts, writable, writers, backups };
      }),
    );
    const { located, revision, recipe, mounts, writable, writers, backups } = plan;
    const kind = `unit.${phase}`;
    return yield* commitOperation(
      principal,
      {
        action: "power.update",
        targets: { unit: unitId },
        request: { phase },
        kind,
        unitId,
        scope: Access.unitScope(unitId),
        checks: [
          ...Arr.map(writers, (unit) => ({ action: "power.restart" as const, targets: { unit } })),
          ...Arr.map(backups, (backup) => ({
            action: "backup.create" as const,
            targets: { volume: backup.volume.id },
          })),
        ],
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(mounts, (mount) => Locks.volumeLock(mount.volume_id)),
          ...Arr.map(writers, Locks.unitLock),
        ],
        steps: [
          { tag: RECIPE_STEPS.check, input: { unitId, recipeRevisionId: revision } },
          { tag: UNIT_STEPS.repin, input: { unitId } },
          ...prepareAll(
            unitId,
            Arr.map(mounts, (mount) => ({ volumeId: mount.volume_id, target: mount.target })),
            located.unit.kind === "game",
            workerImage,
          ),
          ...recipeRun(
            unitId,
            revision,
            recipe,
            phase,
            writable,
            workerImage,
            [
              ...Arr.flatMap(backups, (backup) => backup.steps),
              ...(phase === "reinstall"
                ? [{ tag: RECIPE_STEPS.wipe, input: { unitId, recipeRevisionId: revision } }]
                : []),
            ],
            [{ tag: UNIT_STEPS.repinned, input: { unitId } }],
          ),
        ],
        write: Effect.fn("UnitChanges.recheckWriters")(function* () {
          yield* requireComplete({ unit: unitId });
          yield* refuseNewWriters(unitId, writable, writers);
          for (const backup of backups) {
            yield* refuseIfDestinationGone(backup.destination);
          }
          const current = yield* fetchUnit(located.unit.id);
          // Its workers run at the server's limits, which the run's lock holds from the budget.
          yield* BudgetUsage.admitUnit(unitId, current.unit.limits);
          const none: ReadonlyArray<Events.EventDraft> = [];
          return none;
        }),
      },
      ready,
    );
  });

  return { deploy, source, cancelDeploy, runRecipe };
});
