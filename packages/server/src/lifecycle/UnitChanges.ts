/**
 * Direct per-server requests: create, edit (against the revision the caller read), delete, and
 * recipe runs. A create commits its catalog rows together with the operation that does the rest
 * (pin, prepare, install, start). An edit that must pin an image or prepare volumes first saves
 * nothing until its operation has done that (`UnitEdits`). Saving never restarts a server: the
 * container keeps its old config until the next restart, and `config.pendingRestart` says so.
 */
import { Access, Catalog, type Events, Ids, type Runtime } from "@alloco/contract";
import type { Recipe, Volume as RecipeVolume } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Struct from "effect/Struct";

import { type Check, Authorizer, type Refusal } from "#access/Authorizer.ts";
import { NodePorts, refuseUnallowedRecipe } from "#access/Organisations.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import type { ActionTargets } from "#access/Targets.ts";
import * as BuildRows from "#builds/BuildRows.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import { fetchProject } from "#catalog/Projects.ts";
import { fetchUnit, type Located } from "#catalog/UnitRows.ts";
import { callerSees, insertPort, insertUnit, refuseDependants, staleUnit } from "#catalog/Units.ts";
import * as Crypto from "#crypto/Crypto.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import type { EngineOffline } from "#engine/Errors.ts";
import { resourceChanged } from "#events/Drafts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Repeats from "#ops/Repeats.ts";
import type * as Steps from "#ops/Steps.ts";
import { ManagedFiles, refuseSharedPlaces } from "#storage/ManagedFiles.ts";
import { preparationSteps } from "#storage/VolumeProvisioner.ts";
import { DEFAULT_VOLUMES_DIR, volumeChanged, writersOf } from "#storage/VolumeRows.ts";
import { Conflict, type Invalid, type StoreFailure } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import { backupSteps, refuseIfDestinationGone } from "./Backups.ts";
import * as MovedValues from "./MovedValues.ts";
import { RECIPE_STEPS, type RecipePhase } from "./RecipeSteps.ts";
import { appendHistory } from "./reconciler/ReconcileRows.ts";
import { UnitContainers } from "./UnitContainers.ts";
import * as UnitEdits from "./UnitEdits.ts";
import { mountRefusal, projectVolume, requireRecipeMounts } from "./UnitEdits.ts";
import {
  type AskedSpec,
  declaredFiles,
  declaredShareGroup,
  invalid,
  limitsOfRecipe,
  mountsOf,
  NO_FILES,
  recipeIdOf,
  recipeOf,
  refuseMisfit,
  refuseRecipeMisfit,
  refuseUnpublishedPorts,
  runningRecipe,
  specOfProcess,
  specOfRecipe,
  fitsMemory,
  heldDigest,
  recordedProcess,
  sealAll,
  setsSecret,
  startable,
  type StoredVariable,
  unitVariables,
} from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";
import { attachOwned, insertVolume, writeFiles, writeVariable } from "./UnitWrites.ts";

export interface Options {
  /**
   * alloco's own pinned image, used for volume preparation, recipe steps and image-user lookups.
   */
  readonly workerImage: string;
  /** The parent directory for volumes created with a new server. */
  readonly volumesDir?: string | undefined;
}

/**
 * A requested mount with its volume id resolved (pre-generated for volumes created with the
 * server).
 */
interface AskedMount {
  readonly volumeId: Ids.VolumeId;
  readonly target: string;
  readonly readOnly: boolean;
  readonly create: { readonly name: string; readonly capBytes: number } | null;
}

/** One request's change: its checks, locks and writes, and the operation steps that follow. */
interface Change<A extends Access.Action, E> {
  readonly action: A;
  readonly targets: ActionTargets[A];
  /** What makes a repeat: the caller's request, never ids generated per attempt. */
  readonly request: unknown;
  readonly kind: string;
  readonly unitId: Ids.UnitId;
  readonly scope: Events.EventScope;
  readonly checks: ReadonlyArray<Check>;
  readonly locks: ReadonlyArray<Locks.ResourceLockKey>;
  readonly steps: ReadonlyArray<Steps.StepDefinition>;
  /**
   * Extra operation input recorded beside the server and request, for its steps and later readers.
   */
  readonly input?: Readonly<Record<string, unknown>>;
  /**
   * The catalog writes, run in the authorizing commit; receives the operation id if one follows.
   */
  readonly write: (
    operationId: Ids.OperationId | null,
  ) => Effect.Effect<ReadonlyArray<Events.EventDraft>, E, SqlClient.SqlClient>;
}

/** Failed by `checkOnly` to roll back its savepoint; never escapes it. */
class CheckedOnly extends Schema.TaggedError<CheckedOnly>()("CheckedOnly", {}) {}

const isCheckedOnly = Schema.is(CheckedOnly);

/**
 * Runs `effect` in a savepoint of the caller's transaction, then rolls back everything it wrote.
 * Used to fully validate an edit that its operation saves later.
 */
const checkOnly = <E, R>(
  effect: Effect.Effect<unknown, E, R>,
): Effect.Effect<void, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
  SqlClient.SqlClient.use((sql) =>
    sql.withTransaction(Effect.andThen(effect, Effect.fail(CheckedOnly.make()))),
  ).pipe(Effect.catchIf(isCheckedOnly, () => Effect.void));

/**
 * Prepares every mounted volume; each phase skips work already done. `pinnedBy` names the step
 * that pinned the image an app's volumes are seeded from, if the unit does not record it yet.
 */
const prepareAll = (
  unitId: Ids.UnitId,
  mounts: ReadonlyArray<{ readonly volumeId: Ids.VolumeId; readonly target: string }>,
  game: boolean,
  workerImage: string,
  pinnedBy?: string,
) =>
  Arr.flatMap(mounts, (mount) =>
    preparationSteps(mount.volumeId, {
      workerImage,
      // Seed an app's empty volume from the image's contents where the image declares that VOLUME.
      seed: game ? undefined : { unitId, path: mount.target, optional: true, pinnedBy },
    }),
  );

/** Runs a server's recipe on its writable volumes, stopping their other writers meanwhile. */
const recipeRun = (
  unitId: Ids.UnitId,
  revision: Ids.RecipeRevisionId,
  recipe: Recipe,
  phase: RecipePhase,
  writable: ReadonlyArray<Ids.VolumeId>,
  workerImage: string,
  between: ReadonlyArray<Steps.StepDefinition>,
  beforeRestart: ReadonlyArray<Steps.StepDefinition> = [],
): ReadonlyArray<Steps.StepDefinition> => [
  { tag: RECIPE_STEPS.stopWriters, input: { unitId, volumeIds: writable } },
  ...between,
  ...Arr.map(
    phase === "install" ? recipe.install : (recipe[phase] ?? recipe.install),
    (_, index) => ({
      tag: RECIPE_STEPS.step,
      input: { unitId, recipeRevisionId: revision, phase, index, workerImage },
    }),
  ),
  ...beforeRestart,
  { tag: RECIPE_STEPS.restartWriters, input: { unitId } },
];

const otherWriters = Effect.fn("UnitChanges.otherWriters")(function* (
  unitId: Ids.UnitId,
  volumes: ReadonlyArray<Ids.VolumeId>,
) {
  const writers = yield* Effect.forEach(volumes, writersOf, { concurrency: 1 });
  return Arr.filter(
    Arr.dedupe(Arr.map(Arr.flatten(writers), (writer) => writer.unitId)),
    (unit) => unit !== unitId,
  );
});

/**
 * In the submission's transaction: a recipe run stops only the writers its operation locked and
 * was allowed to restart, so a writer that appeared since refuses it.
 */
const refuseNewWriters = Effect.fn("UnitChanges.refuseNewWriters")(function* (
  unitId: Ids.UnitId,
  volumes: ReadonlyArray<Ids.VolumeId>,
  locked: ReadonlyArray<Ids.UnitId>,
) {
  const now = yield* otherWriters(unitId, volumes);
  if (!Arr.every(now, (unit) => locked.includes(unit))) {
    return yield* invalid("Another server started writing to these volumes: try again.");
  }
});

const recipeIdIfAny = (revision: Ids.RecipeRevisionId | undefined) =>
  revision === undefined ? Effect.succeed(null) : recipeIdOf(revision);

const filesOf = (recipe: Recipe | undefined) =>
  recipe === undefined ? NO_FILES : declaredFiles(recipe);

const createdLimits = (input: Catalog.UnitCreate, recipe: Recipe | undefined) =>
  input.limits ?? (recipe === undefined ? Catalog.DEFAULT_LIMITS : limitsOfRecipe(recipe));

const when = <A>(condition: boolean, items: ReadonlyArray<A>): ReadonlyArray<A> =>
  condition ? items : [];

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

type Shape = Effect.Success<ReturnType<typeof make>>;

/** A redeploy whose digest another one saved first: it rolls its operation back. */
class RedeployUnchanged extends Schema.TaggedError<RedeployUnchanged>()("RedeployUnchanged", {}) {}

/**
 * The pre-check for a change that starts an operation, given its extra checks: the API verifies
 * the caller's rights to all of them first, then engine readiness, so a refused caller never
 * learns the engine's state. A no-op in tests.
 */
type Ready = (
  checks: ReadonlyArray<Check>,
) => Effect.Effect<void, Refusal | Invalid | StoreFailure | EngineOffline>;

export class UnitChanges extends Context.Service<UnitChanges, Shape>()(
  "alloco/lifecycle/UnitChanges",
) {}

const make = Effect.fn("UnitChanges.make")(function* (options: Options) {
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;
  const { workerImage } = options;
  const authorizer = yield* Authorizer;
  const operationRunner = yield* OperationRunner;
  const readDb = yield* ReadDb;
  const secrets = yield* Secrets;
  const nodePorts = yield* NodePorts;
  const hostPorts = yield* HostPorts.HostPorts;
  const managedFiles = yield* ManagedFiles;
  const containers = yield* UnitContainers;

  /**
   * Commits `change` as one authorized transaction, together with its follow-up operation (steps
   * and locks) if it has one. A repeated request whose operation is still running returns that
   * operation instead of starting another. A change that runs an operation first checks `ready`,
   * before writing, locking or journaling anything.
   */
  const commit = <A extends Access.Action, E>(
    principal: PrincipalLoader.Principal,
    change: Change<A, E>,
    ready: Ready,
  ) => {
    const key = Crypto.sha256Hex(canonicalJson([change.kind, change.unitId, change.request]));
    return change.steps.length === 0
      ? authorizer
          .run(
            principal,
            change.action,
            change.targets,
            () =>
              Repeats.answerRepeat(key).pipe(
                Effect.andThen(Locks.assertUnlocked(change.locks)),
                Effect.andThen(change.write(null)),
                Effect.map((events) => {
                  const result: Ids.OperationId | null = null;
                  return { result, events };
                }),
              ),
            { additionalChecks: change.checks },
          )
          .pipe(Repeats.orRunning)
      : ready(change.checks).pipe(
          Effect.andThen(
            operationRunner.submit<A, E | Repeats.AlreadyRunning | SqlError.SqlError>(
              principal,
              change.action,
              change.targets,
              {
                kind: change.kind,
                scope: change.scope,
                steps: change.steps,
                locks: change.locks,
                requiredChecks: change.checks,
                refs: { requestKey: key },
                input: change.input,
                beforeInsert: () => Repeats.answerRepeat(key),
                afterInsert: (operationId) => change.write(operationId),
              },
            ),
          ),
          Repeats.orRunning,
        );
  };

  /**
   * The step that pins and records `spec`, if needed. For a create, its failure undoes the create,
   * including the volumes created with it.
   */
  const processStep = (
    unitId: Ids.UnitId,
    spec: AskedSpec | undefined,
    recipeRevisionId: Ids.RecipeRevisionId | null,
    creating?: { readonly volumes: ReadonlyArray<Ids.VolumeId> },
  ): ReadonlyArray<Steps.StepDefinition> =>
    spec === undefined
      ? []
      : [
          {
            tag: UNIT_STEPS.process,
            input: { unitId, spec, recipeRevisionId, workerImage, ...(creating && { creating }) },
          },
        ];

  // One snapshot: read apart, an operation that applies the limits in between would leave the
  // container's old limits beside a finished step, and read as limits Docker refused.
  const answer = (unitId: Ids.UnitId, operationId: Ids.OperationId | null) =>
    Effect.map(
      readDb.read(SqlClient.SqlClient.use((sql) => sql.withTransaction(fetchUnit(unitId)))),
      (located): Catalog.UnitChange => ({ unit: located.unit, operationId }),
    );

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
    yield* writeFiles(unitId, filesOf(recipe), now);
    yield* refuseSharedPlaces(unitId);
    // Admit against the org budget if creation will start the server or run recipe install steps.
    const runsInstall = recipe !== undefined && recipe.install.length > 0;
    if ((input.start === true || runsInstall) && operationId !== null) {
      yield* BudgetUsage.admitUnit(unitId, limits);
    }
    // File History under the server, alongside the operation that creates it.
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
    const steps: ReadonlyArray<Steps.StepDefinition> = [
      ...processStep(unitId, spec, revision ?? null, { volumes: madeVolumes }),
      ...prepareAll(unitId, mounts, game, workerImage),
      ...(recipe === undefined || revision === undefined
        ? []
        : recipeRun(unitId, revision, recipe, "install", writable, workerImage, [])),
      ...when(input.start === true, [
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

  const applyFresh = Effect.fn("UnitChanges.applyFresh")(function* (
    principal: PrincipalLoader.Principal,
    checked: Catalog.Unit,
    input: Catalog.UnitUpdate,
    values: ReadonlyArray<StoredVariable>,
    operationId: Ids.OperationId | null,
  ) {
    const current = yield* fetchUnit(checked.id);
    // What the edit takes was read off `checked`: limits it leaves alone there may be a resize
    // of the server as someone else has saved it since.
    if (current.unit.revision !== checked.revision) {
      return yield* staleUnit(current.unit, checked.revision);
    }
    const plan = yield* UnitEdits.planEdit(current, input, values);
    const now = yield* Clock.currentTimeMillis;
    const { actor } = yield* PrincipalLoader.loadSubject(principal, now);
    return yield* UnitEdits.applyEdit(plan, input, {
      sees: callerSees(principal),
      filedAs: { actor: PrincipalLoader.actorKey(actor), operationId },
      secrets,
      pinned: null,
      values,
    });
  });

  /**
   * Seals the secrets a move sets, in a commit of their own, so no plaintext reaches the journal.
   * Nothing refers to them until the move is saved: a refused move leaves only versions the store
   * purges as unreferenced (`Secrets.purgeUnreferenced`).
   */
  const sealedValues = (
    principal: PrincipalLoader.Principal,
    located: Located,
    plan: UnitEdits.EditPlan,
    checks: ReadonlyArray<Check>,
  ) => {
    const plain = Arr.map(plan.values, (value) => ({
      key: value.key,
      secret: value.kind === "secret",
      value: value.value ?? "",
    }));
    if (!Arr.some(plain, (value) => value.secret)) {
      return Effect.succeed(
        Arr.map(plain, (value): StoredVariable => ({
          key: value.key,
          kind: "value",
          value: value.value,
        })),
      );
    }
    const unitId = located.unit.id;
    return authorizer.run(
      principal,
      "unit.update",
      { unit: unitId },
      () =>
        Effect.map(sealAll(secrets, located.organisationId, plain), (result) => ({
          result,
          events: [],
        })),
      { additionalChecks: checks },
    );
  };

  /**
   * Edits a server against the revision the caller read.
   * - A catalog-only edit is saved by the request itself.
   * - An edit that also changes the running container's limits is saved the same way, then an
   *   operation applies the limits.
   * - An edit that must first pin an image or prepare volumes (a "staged" edit) runs an operation
   *   that does that, then saves the whole edit in one commit. Until then nothing in the server's
   *   configuration is saved (volume ownership claims and preparation from `resolve` do persist
   *   once disk permissions are written). The request still validates a staged edit in a
   *   rolled-back savepoint before starting the operation.
   */
  const update = Effect.fn("UnitChanges.update")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Catalog.UnitUpdate,
    ready: Ready = () => Effect.void,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    const plan = yield* readDb.read(UnitEdits.planEdit(located, input));
    const mounts = plan.mounts;
    const touched =
      mounts === null
        ? []
        : Arr.dedupe([...Arr.map(mounts.attach, (mount) => mount.volumeId), ...mounts.detach]);
    const pinning = Option.isSome(plan.spec);
    // The basis first: a value that turns secret after it is refused as saved meanwhile.
    const sent =
      plan.values.length === 0
        ? null
        : {
            basis: yield* readDb.read(MovedValues.basisOf(unitId, plan.values)),
            secret:
              Arr.some(plan.values, ({ kind }) => kind === "secret") ||
              (yield* readDb.read(MovedValues.replacesSecret(unitId, plan.values))),
          };
    const settings = { scope: Access.unitScope(unitId) };
    // Only a change: limits sent back as they are, as the panel and deploys do, resize nothing.
    const resized =
      input.limits !== undefined && !UnitEdits.sameLimits(input.limits, located.unit.limits);
    const checks: ReadonlyArray<Check> = [
      ...when(resized, [{ action: "unit.resize" as const, targets: { unit: unitId } }]),
      ...when(plan.moved, [
        { action: "config.write" as const, targets: settings },
        // Another revision is another version of what runs: an update, as running one is.
        { action: "power.update" as const, targets: { unit: unitId } },
      ]),
      ...when(sent?.secret === true, [{ action: "secret.write" as const, targets: settings }]),
      ...when(pinning && located.unit.recipeId === null, [
        { action: "unit.custom" as const, targets: { project: located.unit.projectId } },
      ]),
      ...Arr.map(touched, (volume) => ({ action: "volume.update" as const, targets: { volume } })),
    ];
    const values = yield* sealedValues(principal, located, plan, checks);
    // What is journaled: the edit without its values, which travel sealed.
    const request = Struct.omit(input, ["values"]);
    const moving =
      sent === null
        ? null
        : { basis: sent.basis, repeat: yield* readDb.read(MovedValues.repeatOf(values)) };
    const staged = UnitEdits.needsSteps(plan);
    const lockedVolumes = Arr.dedupe([
      ...(mounts === null ? [] : Arr.map(mounts.wanted, (mount) => mount.volumeId)),
      ...touched,
      ...Arr.map(plan.unprepared, (mount) => mount.volumeId),
    ]);
    const volumeLocks = Arr.map(lockedVolumes, Locks.volumeLock);
    const limits: ReadonlyArray<Steps.StepDefinition> = plan.liveLimits
      ? [{ tag: UNIT_STEPS.limits, input: { unitId } }]
      : [];
    const steps: ReadonlyArray<Steps.StepDefinition> = staged
      ? [
          {
            tag: UNIT_STEPS.resolve,
            input: {
              unitId,
              spec: Option.getOrNull(plan.spec),
              workerImage,
              volumes: yield* readDb.read(UnitEdits.mountedAfter(plan)),
            },
          },
          ...prepareAll(
            unitId,
            plan.unprepared,
            located.unit.kind === "game",
            workerImage,
            pinning ? UNIT_STEPS.resolve : undefined,
          ),
          {
            tag: UNIT_STEPS.commitEdit,
            input: {
              unitId,
              request,
              ...(moving === null ? {} : { values, basis: moving.basis }),
            },
          },
          ...limits,
        ]
      : limits;
    const operationId = yield* commit(
      principal,
      {
        action: "unit.update",
        targets: { unit: unitId },
        // A repeat asks for the same values; a secret counts by its keyed digest.
        request: moving === null ? request : { ...request, values: moving.repeat },
        kind: "unit.update",
        unitId,
        scope: Access.unitScope(unitId),
        checks,
        // A staged edit locks its volumes while preparing them; other edits only need them
        // unlocked while saving.
        locks: staged ? [Locks.unitLock(unitId), ...volumeLocks] : [Locks.unitLock(unitId)],
        steps,
        write: (operationId) =>
          staged
            ? Effect.as(
                checkOnly(applyFresh(principal, located.unit, request, values, operationId)),
                [],
              )
            : Effect.andThen(
                Locks.assertUnlocked(volumeLocks),
                applyFresh(principal, located.unit, request, values, operationId),
              ),
      },
      ready,
    );
    // Already saved: redact secret files it stopped managing now (or on the watcher's next pass).
    if (!staged) {
      yield* managedFiles.redactDropped(unitId, null).pipe(
        Effect.catchTags({
          HostFsError: (error) => Effect.logWarning("a dropped managed file stayed", error),
          SymlinkRefused: (error) => Effect.logWarning("a dropped managed file stayed", error),
        }),
      );
    }
    return yield* answer(unitId, operationId);
  });

  const remove = Effect.fn("UnitChanges.remove")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    const operationId = yield* commit(
      principal,
      {
        action: "unit.delete",
        targets: { unit: unitId },
        request: {},
        kind: "unit.delete",
        unitId,
        scope: Access.projectScope(located.unit.projectId),
        checks: [],
        // Lock its volumes too: once the container is gone, the delete redacts any secret-holding
        // managed files it rendered in them (plain files stay intact).
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(located.unit.config.mounts, (mount) => Locks.volumeLock(mount.volumeId)),
        ],
        steps: [{ tag: UNIT_STEPS.delete, input: { unitId } }],
        write: () =>
          Effect.as(
            Effect.flatMap(fetchUnit(unitId), (found) =>
              refuseDependants(found, callerSees(principal)),
            ),
            [],
          ),
      },
      // The API already refuses this while the engine is down.
      () => Effect.void,
    );
    if (operationId === null) return yield* Effect.die("a delete always runs an operation");
    return operationId;
  });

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
    const operationId = yield* commit(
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
    if (operationId === null) return yield* Effect.die("a recipe run always runs an operation");
    return operationId;
  });

  /**
   * Asks the registry for the server's image again with its organisation's credentials. When the
   * digest moved (or with `force`), an operation saves it and restarts a running server on it; a
   * stopped server keeps its state and runs the new digest at its next start.
   */
  const redeploy = Effect.fn("UnitChanges.redeploy")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    input: Runtime.RedeployRequest,
  ) {
    const located = yield* readDb.read(fetchUnit(unitId));
    const { before } = yield* readDb.read(recordedProcess(unitId));
    if (before === null) return yield* invalid(`${unitId} runs no image yet.`);
    if (Option.isSome(BuildRows.builtFrom(before.image))) {
      return yield* invalid(`${unitId} runs a build's image: deploy a new build instead.`);
    }
    const held = yield* readDb.read(heldDigest(unitId, before.image));
    const imageDigest = yield* containers.pin(located.unit.projectId, before.image).pipe(
      Effect.catchTags({
        ImageUnresolved: (unresolved) =>
          Conflict.make({ code: "image_unresolved", detail: unresolved.message }),
      }),
    );
    const result = (
      from: string | null,
      operationId: Ids.OperationId | null,
    ): Runtime.RedeployResult => ({
      unitId,
      image: before.image,
      imageDigest,
      changed: from !== imageDigest,
      operationId,
    });
    // The digest answers the image read above; an edit since then asked about another.
    const refuseIfImageMoved = Effect.fn("UnitChanges.refuseIfImageMoved")(function* () {
      yield* fetchUnit(unitId);
      const { before: now } = yield* recordedProcess(unitId);
      if (now?.image !== before.image) {
        return yield* Conflict.make({
          code: "stale_revision",
          detail: `${unitId}'s image changed while its redeploy was asked. Retry it.`,
        });
      }
    });
    const unforced = input.force !== true;
    if (Option.getOrNull(held) === imageDigest && unforced) {
      yield* readDb.read(refuseIfImageMoved());
      return result(imageDigest, null);
    }
    // Another redeploy may have saved a digest while the registry was asked: the transition this
    // one files starts from the digest held at commit.
    const heldAtCommit = yield* Ref.make(Option.getOrNull(held));
    const committed = yield* Effect.suspend(() =>
      commit(
        principal,
        {
          action: "power.redeploy",
          targets: { unit: unitId },
          request: { force: !unforced, imageDigest },
          kind: "unit.redeploy",
          unitId,
          scope: Access.unitScope(unitId),
          checks: [],
          locks: [Locks.unitLock(unitId)],
          steps: [
            {
              tag: UNIT_STEPS.repin,
              input: { unitId, resolved: { image: before.image, imageDigest } },
            },
            { tag: UNIT_STEPS.repinned, input: { unitId } },
            { tag: UNIT_STEPS.restart, input: { unitId, mode: "restart" } },
          ],
          write: Effect.fn("UnitChanges.redeployWrite")(function* (operation) {
            yield* refuseIfImageMoved();
            const from = yield* Effect.map(heldDigest(unitId, before.image), Option.getOrNull);
            if (from === imageDigest && unforced) return yield* RedeployUnchanged.make({});
            yield* Ref.set(heldAtCommit, from);
            const now = yield* Clock.currentTimeMillis;
            const { actor } = yield* PrincipalLoader.loadSubject(principal, now);
            const filed = yield* appendHistory({
              unitId,
              actor: PrincipalLoader.actorKey(actor),
              verb: "unit.redeploy",
              detail: { image: before.image, from, to: imageDigest, changed: from !== imageDigest },
              at: now,
              operationId: operation,
            });
            return [filed];
          }),
        },
        // The API already refuses this while the engine is down.
        () => Effect.void,
      ),
    ).pipe(Effect.asSome, Effect.catchTags({ RedeployUnchanged: () => Effect.succeedNone }));
    if (Option.isNone(committed)) return result(imageDigest, null);
    const operationId = committed.value;
    if (operationId === null) return yield* Effect.die("a redeploy always runs an operation");
    const from = yield* Ref.get(heldAtCommit);
    return result(from, operationId);
  });

  return { create, update, remove, runRecipe, redeploy };
});

export const layer = (options: Options) => Layer.effect(UnitChanges, make(options));
