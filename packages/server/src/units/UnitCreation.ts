import { Access, Catalog, Ids, type Events } from "@alloco/contract";
import type { Recipe, Volume as RecipeVolume } from "@alloco/contract/recipe-format";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Struct from "effect/Struct";

import type { Check } from "#access/Authorizer.ts";
import { refuseUnallowedRecipe, NodePorts } from "#access/OrganisationService.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import { fetchProject } from "#catalog/ProjectService.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { insertUnit, insertPort } from "#catalog/UnitService.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Locks from "#ops/Locks.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { mutateInTx, refuseSharedPlaces } from "#storage/ManagedPlaces.ts";
import { volumeChanged } from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import { appendHistory } from "./reconciler/ReconcileRows.ts";
import type { UnitChangeCommits } from "./UnitChangeCommits.ts";
import {
  type AskedMount,
  when,
  type Ready,
  otherWriters,
  prepareAll,
  recipeRun,
  refuseNewWriters,
} from "./UnitChangePlans.ts";
import { projectVolume, mountRefusal, requireRecipeMounts } from "./UnitEdits.ts";
import {
  declaredFiles,
  limitsOfRecipe,
  NO_FILES,
  recipeIdOf,
  invalid,
  recipeOf,
  refuseRecipeMisfit,
  specOfProcess,
  startable,
  fitsMemory,
  type AskedSpec,
  specOfRecipe,
  declaredShareGroup,
  unitVariables,
  refuseMisfit,
  refuseUnpublishedPorts,
  setsSecret,
} from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";
import { insertVolume, attachOwned, writeVariable, writeFiles } from "./UnitWrites.ts";

const recipeIdIfAny = (revision: Ids.RecipeRevisionId | undefined) =>
  revision === undefined ? Effect.succeed(null) : recipeIdOf(revision);

const filesOf = (recipe: Recipe | undefined) =>
  recipe === undefined ? NO_FILES : declaredFiles(recipe);

const createdLimits = (input: Catalog.UnitCreate, recipe: Recipe | undefined) =>
  input.limits ?? (recipe === undefined ? Catalog.DEFAULT_LIMITS : limitsOfRecipe(recipe));

const createChecks = (
  projectId: Ids.ProjectId,
  input: Catalog.UnitCreate,
  mounts: ReadonlyArray<AskedMount>,
  publishes: boolean,
  secrets: boolean,
  writers: ReadonlyArray<Ids.UnitId>,
): ReadonlyArray<Check> => {
  const existing = Arr.filter(mounts, (mount) => mount.create === null);
  return [
    // Whatever its kind, a server without a recipe revision runs what its creator names.
    ...when(input.recipeRevisionId === undefined, [
      { action: "unit.custom" as const, targets: { project: projectId } },
    ]),
    ...Arr.map(existing, (mount) => ({
      action: "volume.update" as const,
      targets: { volume: mount.volumeId },
    })),
    ...when(existing.length < mounts.length, [
      { action: "volume.create" as const, targets: { project: projectId } },
    ]),
    ...when(secrets, [
      { action: "secret.write" as const, targets: { scope: Access.projectScope(projectId) } },
    ]),
    ...when(publishes, [
      { action: "network.write" as const, targets: { scope: Access.projectScope(projectId) } },
    ]),
    ...when(input.start === true, [
      { action: "power.startNew" as const, targets: { project: projectId } },
    ]),
    ...Arr.map(writers, (unit) => ({ action: "power.restart" as const, targets: { unit } })),
  ];
};

interface UnitCreationDependencies {
  readonly volumesDir: string;
  readonly processStep: UnitChangeCommits["processStep"];
  readonly workerImage: string;
  readonly commit: UnitChangeCommits["commit"];
  readonly answer: UnitChangeCommits["answer"];
}

export const makeUnitCreation = Effect.fnUntraced(function* ({
  volumesDir,
  processStep,
  workerImage,
  commit,
  answer,
}: UnitCreationDependencies) {
  const readDb = yield* ReadDb;
  const nodePorts = yield* NodePorts;
  const secrets = yield* Secrets;
  const hostPorts = yield* HostPorts.HostPorts;

  /**
   * Reads what a new server runs before its commit; safe because recipe revisions are immutable.
   */
  const createdProcess = Effect.fn("UnitChanges.createdProcess")(function* (
    project: Ids.ProjectId,
    input: Catalog.UnitCreate,
  ) {
    const revision = input.recipeRevisionId;
    if (revision !== undefined && input.process !== undefined) {
      return yield* invalid(
        "A server made from a recipe runs its recipe's process: name a process or a recipe revision.",
      );
    }
    // The recipe revision was validated when written, by the same parser used here.
    const recipe = revision === undefined ? undefined : yield* readDb.read(recipeOf(revision));
    if (recipe !== undefined) yield* refuseRecipeMisfit(recipe, input.kind, false);
    const asked =
      input.process === undefined
        ? undefined
        : yield* readDb.read(specOfProcess(project, input.process));
    if (asked !== undefined) {
      yield* startable(asked);
      yield* fitsMemory(asked, input.limits ?? Catalog.DEFAULT_LIMITS);
    }
    const spec: AskedSpec | undefined = recipe !== undefined ? specOfRecipe(recipe) : asked;
    if (input.start === true && spec === undefined) {
      return yield* invalid("A server starts once it names its process or recipe revision.");
    }
    return { revision, recipe, spec };
  });

  const askedMounts = (mounts: ReadonlyArray<Catalog.CreateMountInput>) =>
    Effect.forEach(
      mounts,
      (mount): Effect.Effect<AskedMount> =>
        "create" in mount
          ? Effect.map(Ids.make("vol"), (volumeId) => ({
              volumeId,
              target: mount.target,
              readOnly: mount.readOnly ?? false,
              create: mount.create,
            }))
          : Effect.succeed({
              volumeId: mount.volumeId,
              target: mount.target,
              readOnly: mount.readOnly ?? false,
              create: null,
            }),
      { concurrency: 1 },
    );

  /**
   * Records each mount, creating its volume first if needed. The volume is owned by the unit's
   * user once known, and refused if another user owns it. Returns the volume events to publish.
   */
  const attachAsked = Effect.fn("UnitChanges.attachAsked")(function* (
    project: Catalog.Project,
    unitId: Ids.UnitId,
    mounts: ReadonlyArray<AskedMount>,
    declared: ReadonlyArray<RecipeVolume>,
    user: { readonly uid: number; readonly gid: number } | null,
    now: number,
  ) {
    const events: Array<Events.EventDraft> = [];
    for (const mount of mounts) {
      const shareGroupGid = declaredShareGroup(declared, mount.target);
      if (mount.create === null) {
        yield* projectVolume(project.id, mount.volumeId);
      } else {
        const made = { volumeId: mount.volumeId, ...mount.create, shareGroupGid };
        yield* insertVolume(project, made, volumesDir, now);
        events.push(volumeChanged(project.id, mount.volumeId, 1, now));
      }
      const request = { unitId, ...Struct.omit(mount, ["create"]), user, shareGroupGid };
      const adopted = yield* attachOwned(request, now).pipe(
        Effect.catchTags({
          NestedMountInvalid: mountRefusal,
          VolumeOwnershipConflict: mountRefusal,
        }),
      );
      events.push(...adopted);
    }
    return events;
  });

  const createBody = Effect.fn("UnitChanges.createBody")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    projectId: Ids.ProjectId,
    input: Catalog.UnitCreate,
    process: Effect.Success<ReturnType<typeof createdProcess>>,
    mounts: ReadonlyArray<AskedMount>,
    ports: ReadonlyArray<Catalog.PortCreate>,
    inUse: HostPorts.InUse | undefined,
    operationId: Ids.OperationId | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const project = yield* fetchProject(projectId);
    const { recipe, revision, spec } = process;
    const values = input.values ?? {};
    const given = input.variables ?? [];
    const limits = createdLimits(input, recipe);
    const recipeId = yield* recipeIdIfAny(revision);
    if (recipeId !== null) yield* refuseUnallowedRecipe(project.organisationId, recipeId);
    yield* insertUnit(principal, unitId, project, { ...input, recipeId, limits });
    const declared = recipe?.volumes ?? [];
    yield* requireRecipeMounts(declared, mounts);
    const volumeEvents = yield* attachAsked(
      project,
      unitId,
      mounts,
      declared,
      spec?.user ?? null,
      now,
    );
    const located = yield* fetchUnit(unitId);
    for (const port of ports) yield* insertPort(located, port, { nodePorts, inUse });
    const variables = yield* unitVariables(secrets, project, recipe, values, given);
    for (const variable of variables) yield* writeVariable(unitId, variable, now);
    if (recipe !== undefined) yield* refuseMisfit(unitId, recipe, {});
    yield* mutateInTx(
      unitId,
      Effect.andThen(writeFiles(filesOf(recipe), now), refuseSharedPlaces(unitId)),
    );
    // Admit against the org budget if creation will start the server or run recipe install steps.
    const runsInstall = recipe !== undefined && recipe.install.length > 0;
    if ((input.start === true || runsInstall) && operationId !== null) {
      yield* BudgetUsage.admitUnit(unitId, limits);
    }
    const { actor } = yield* PrincipalLoader.loadSubject(principal, now);
    const created = yield* appendHistory({
      unitId,
      actor: PrincipalLoader.actorKey(actor),
      verb: "unit.created",
      detail: {},
      at: now,
      operationId,
    });
    const made = yield* fetchUnit(unitId);
    const events = [
      resourceChanged({
        scope: Access.projectScope(project.id),
        resourceId: unitId,
        revision: located.unit.revision,
        kind: "unit",
        now,
      }),
      ...volumeEvents,
      created,
    ];
    return { unit: made.unit, events };
  });

  const create = Effect.fn("UnitChanges.create")(function* (
    principal: PrincipalLoader.Principal,
    projectId: Ids.ProjectId,
    input: Catalog.UnitCreate,
    ready: Ready = () => Effect.void,
  ) {
    const process = yield* createdProcess(projectId, input);
    const { recipe, revision, spec } = process;
    const unitId = yield* Ids.make("unt");
    const mounts = yield* askedMounts(input.mounts ?? []);
    const ports: ReadonlyArray<Catalog.PortCreate> =
      input.ports ??
      Arr.map(recipe?.ports ?? [], (port) => ({
        containerPort: port.containerPort,
        protocol: port.protocol,
        ...(port.http || port.exposure === "http" ? { http: true } : {}),
      }));
    if (recipe !== undefined) yield* refuseUnpublishedPorts(recipe, ports);
    const publishes = Arr.some(ports, (port) => (port.hostPort ?? null) !== null);
    // Only a server started at once must find its ports free now; a stopped one is checked at start.
    const inUse = publishes && input.start === true ? yield* hostPorts.inUse : undefined;
    const game = input.kind === "game";
    const writable = Arr.map(
      Arr.filter(mounts, (mount) => !mount.readOnly),
      (mount) => mount.volumeId,
    );
    const writers = recipe === undefined ? [] : yield* readDb.read(otherWriters(unitId, writable));
    const secret = setsSecret(recipe, input.values ?? {}, input.variables ?? []);
    const checks = createChecks(projectId, input, mounts, publishes, secret, writers);
    const madeVolumes = Arr.filterMap(mounts, (mount) =>
      mount.create === null ? Result.failVoid : Result.succeed(mount.volumeId),
    );
    const steps: ReadonlyArray<StepDefinitions.StepDefinition> = [
      ...processStep(unitId, spec, revision ?? null, { volumes: madeVolumes }),
      ...prepareAll(unitId, mounts, game, workerImage),
      ...(recipe === undefined || revision === undefined
        ? []
        : recipeRun(unitId, revision, recipe, "install", writable, workerImage, [])),
      ...when<StepDefinitions.StepDefinition>(input.start === true, [
        { tag: UNIT_STEPS.restart, input: { unitId, mode: "start" } },
      ]),
    ];
    // The server as committed; keep it because its operation may undo it before we could re-read
    // it.
    let made: Catalog.Unit | undefined;
    const operationId = yield* commit(
      principal,
      {
        action: "unit.create",
        targets: { project: projectId },
        request: input,
        kind: "unit.create",
        unitId,
        // Scoped to the new server, so its History and operations show how it was created.
        scope: Access.unitScope(unitId),
        // What a delete must undo if the server's setup never completed.
        input: { made: madeVolumes },
        checks,
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(mounts, (mount) => Locks.volumeLock(mount.volumeId)),
          ...Arr.map(writers, Locks.unitLock),
        ],
        steps,
        write: (operationId) =>
          Effect.map(
            Effect.andThen(
              recipe === undefined ? Effect.void : refuseNewWriters(unitId, writable, writers),
              createBody(
                principal,
                unitId,
                projectId,
                input,
                process,
                mounts,
                ports,
                inUse,
                operationId,
              ),
            ),
            (written) => {
              made = written.unit;
              return written.events;
            },
          ),
      },
      ready,
    );
    // No commit of our own (a repeat of a running request): read it.
    if (made === undefined) return yield* answer(unitId, operationId);
    const change: Catalog.UnitChange = { unit: made, operationId };
    return change;
  });

  return { create };
});
