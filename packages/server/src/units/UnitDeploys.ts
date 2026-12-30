import {
  type Catalog,
  Access,
  type Builds as Wire,
  Ids,
  OperationSteps,
  type Runtime,
  type Sources,
} from "@alloco/contract";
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
import { backupSteps, isFresh } from "#backups/BackupPlans.ts";
import { BuildKit, imageTag, usable } from "#builds/BuildKit.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import { Builds } from "#builds/Builds.ts";
import * as BuildSettings from "#builds/BuildSettings.ts";
import * as BuildSteps from "#builds/BuildSteps.ts";
import { fetchUnit, unitIn } from "#catalog/UnitRows.ts";
import * as Journal from "#ops/Journal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { fetchVolume, requireComplete } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as UnitSources from "./UnitSources.ts";
import { invalid } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";
import * as Submissions from "./UnitSubmissions.ts";

const isTenantScope = Schema.is(Access.TenantScope);
const BuildIdRow = Schema.Struct({ id: Ids.BuildId });

/** What `asked` changes, by name. Each build argument counts on its own. */
const partsOf = (asked: Sources.DeploySource | undefined) =>
  asked === undefined
    ? []
    : [
        ...Object.keys(asked),
        ...Object.keys(asked.kind === "image" ? {} : (asked.args ?? {})).map(
          (name) => `args.${name}`,
        ),
      ];

const REPLACED = {
  outcome: "cancelled",
  error: "A newer deploy replaced this one before it started.",
} as const;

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

export const make = Effect.fnUntraced(function* ({
  workerImage,
}: {
  readonly workerImage: string;
}) {
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const operationRunner = yield* OperationRunner;
  const builds = yield* Builds;
  const buildKit = yield* BuildKit;
  const { submit } = yield* Submissions.make;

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
    const writable = unit.config.mounts.filter(({ readOnly }) => !readOnly);
    const volumes = yield* Effect.forEach(writable, ({ volumeId }) => fetchVolume(volumeId), {
      concurrency: 1,
    });
    const { rollback } = unit.config;
    // One no server has filled yet has nothing to back up.
    const kept = volumes.filter((volume) => !isFresh(volume)).map(({ id }) => id);
    return { projectId: unit.projectId, current, previous, held, rollback, kept };
  });

  const buildFor = Effect.fn("UnitDeploys.buildFor")(function* (
    argsFrom: Ids.BuildId | null,
    held: Sources.UnitSource | null,
    asked: Sources.DeploySource | undefined,
  ) {
    const kept = argsFrom === null ? {} : { argsFrom };
    if ((asked ?? held)?.kind === "dockerfile") {
      const { dockerfileContent, args } = {
        ...(held?.kind === "dockerfile" ? held : {}),
        ...(asked?.kind === "dockerfile" ? asked : {}),
      };
      return dockerfileContent === undefined
        ? yield* invalid("This server has no Dockerfile of its own yet. Send its content.")
        : { dockerfileContent, ...(args === undefined ? {} : { args }), ...kept };
    }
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
    return { repository, ref, ...given, ...kept } satisfies Wire.BuildCreate;
  });

  const deploy = Effect.fn("UnitDeploys.deploy")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Sources.DeployRequest,
  ) {
    const { projectId, current, previous, held, rollback, kept } = yield* readDb.read(
      followed(unitId),
    );
    const { source: asked, undo = false } = input;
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
      undo || (asked === undefined ? current.buildId === null : asked.kind === "image")
        ? undefined
        : yield* buildFor(current.buildId, held, asked);
    const target = undo ? previous : null;
    const image = asked?.kind === "image" ? asked.image : current.image;
    const watched = undo ? null : rollback;
    const saved = watched?.backups === true ? kept : [];
    if (saved.length > 0) yield* readDb.read(requireComplete({ unit: unitId }));
    const backups = yield* readDb.read(
      Effect.forEach(saved, (volume) => backupSteps(volume, "safety", workerImage, false), {
        concurrency: 1,
      }),
    );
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
      { tag: UNIT_STEPS.restart, input: { unitId, mode: "resume", watched: watched !== null } },
      ...(watched === null
        ? []
        : [
            {
              tag: UNIT_STEPS.watch,
              input: {
                unitId,
                workerImage,
                watchMs: watched.watchSeconds * 1000,
                undo: input.rollback !== false,
              },
            } as const,
          ]),
    ];
    const before: ReadonlyArray<StepDefinitions.StepDefinition> =
      backups.length === 0
        ? []
        : [
            { tag: UNIT_STEPS.hold, input: { unitId, volumes: saved } },
            ...backups.flatMap(({ steps }) => steps),
          ];
    if (build !== undefined) yield* usable(buildKit);
    const limits = yield* readDb.read(BuildSettings.read);
    const operationId = yield* submit(principal, {
      action: "power.update",
      targets: { unit: unitId },
      // Arguments may be secret, and a repeat is told by a hash that is stored.
      request:
        asked !== undefined && asked.kind !== "image" && asked.args !== undefined ? buildId : input,
      kind: OperationSteps.DEPLOY_KIND,
      unitId,
      scope: Access.unitScope(unitId),
      checks,
      locks: [],
      steps:
        build === undefined
          ? [...before, ...put]
          : [
              { tag: BuildSteps.specs.turn.tag, input: { buildId } },
              ...BuildSteps.stepsOf(buildId, limits),
              ...before,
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
        return [...replaced, BuildRows.changed({ id: buildId, projectId }, at)];
      }),
    });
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
        yield* Journal.forgetRequest(operation.id);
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

  return { deploy, source, cancelDeploy };
});
