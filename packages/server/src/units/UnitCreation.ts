import { Access, Catalog, Ids, type Events } from "@alloco/contract";
import type { Volume as RecipeVolume } from "@alloco/contract/recipe-format";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { Check } from "#access/Authorizer.ts";
import { NodePorts, refuseUnallowedRecipe } from "#access/Organisations.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as HostPorts from "#catalog/HostPorts.ts";
import { fetchProject } from "#catalog/Projects.ts";
import { fetchUnit } from "#catalog/UnitRows.ts";
import { insertPort, insertUnit } from "#catalog/Units.ts";
import { writeVariable } from "#catalog/Variables.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import * as Locks from "#ops/Locks.ts";
import type * as StepDefinitions from "#ops/StepDefinitions.ts";
import { mutateInTx, refuseSharedPlaces } from "#storage/ManagedFilePlacement.ts";
import { volumeChanged } from "#storage/VolumeRows.ts";
import { insertVolume } from "#storage/Volumes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import { mountRefusal, projectVolume, requireRecipeMounts } from "./UnitEdits.ts";
import * as UnitSpecs from "./UnitSpecs.ts";
import { invalid } from "./UnitSpecs.ts";
import { UNIT_STEPS } from "./UnitSteps.ts";
import * as Submissions from "./UnitSubmissions.ts";
import { when } from "./UnitSubmissions.ts";
import { attachOwned, writeFiles } from "./UnitWrites.ts";

/** A mount as asked for, with the ID its volume has or will be made with. */
interface AskedMount extends UnitSpecs.UnitMount {
  readonly create: { readonly name: string; readonly capBytes: number } | null;
}

/** Makes a new server: its rows in one commit, then what it needs on the node in an operation. */
export const make = Effect.fnUntraced(function* (options: {
  readonly volumesDir: string;
  readonly workerImage: string;
}) {
  const { volumesDir, workerImage } = options;
  const readDb = yield* ReadDb;
  const nodePorts = yield* NodePorts;
  const secrets = yield* Secrets;
  const hostPorts = yield* HostPorts.HostPorts;
  const { save } = yield* Submissions.make;

  /** What the server is to run. A recipe revision never changes, so it is read before the commit. */
  const processOf = Effect.fn("UnitCreation.processOf")(function* (
    project: Ids.ProjectId,
    { recipeRevisionId, process, kind, start, limits }: Catalog.UnitCreate,
  ) {
    if (recipeRevisionId !== undefined && process !== undefined) {
      return yield* invalid(
        "A server made from a recipe runs its recipe's process: name a process or a recipe revision.",
      );
    }
    if (recipeRevisionId !== undefined) {
      const recipe = yield* readDb.read(UnitSpecs.recipeOf(recipeRevisionId));
      yield* UnitSpecs.refuseRecipeMisfit(recipe, kind, false);
      return {
        recipe,
        spec: UnitSpecs.specOfRecipe(recipe),
        limits: limits ?? UnitSpecs.limitsOfRecipe(recipe),
      };
    }
    if (process === undefined && start === true) {
      return yield* invalid("A server starts once it names its process or recipe revision.");
    }
    const spec =
      process === undefined ? null : yield* readDb.read(UnitSpecs.specOfProcess(project, process));
    yield* UnitSpecs.fitsMemory(spec, limits ?? Catalog.DEFAULT_LIMITS);
    return { recipe: undefined, spec, limits: limits ?? Catalog.DEFAULT_LIMITS };
  });

  const askedMount = Effect.fnUntraced(function* (mount: Catalog.CreateMountInput) {
    const { target, readOnly = false } = mount;
    const asked: AskedMount =
      "create" in mount
        ? { volumeId: yield* Ids.make("vol"), target, readOnly, create: mount.create }
        : { volumeId: mount.volumeId, target, readOnly, create: null };
    return asked;
  });

  /** Mounts each volume, made first where the request makes it. */
  const attachAll = Effect.fn("UnitCreation.attachAll")(function* (
    project: Catalog.Project,
    unitId: Ids.UnitId,
    mounts: ReadonlyArray<AskedMount>,
    declared: ReadonlyArray<RecipeVolume>,
    user: UnitSpecs.AskedSpec["user"] | null,
    now: number,
  ) {
    yield* requireRecipeMounts(declared, mounts);
    const events: Array<Events.EventDraft> = [];
    for (const { create, ...mount } of mounts) {
      const { volumeId } = mount;
      const shareGroupGid = UnitSpecs.declaredShareGroup(declared, mount.target);
      if (create === null) yield* projectVolume(project.id, volumeId);
      else {
        yield* insertVolume(project, { volumeId, ...create, shareGroupGid }, volumesDir, now);
        events.push(volumeChanged(project.id, volumeId, 1, now));
      }
      const request = { unitId, ...mount, user: user ?? null, shareGroupGid };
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

  return Effect.fn("UnitChanges.create")(function* (
    principal: PrincipalLoader.Principal,
    projectId: Ids.ProjectId,
    input: Catalog.UnitCreate,
    ready: Submissions.Ready = () => Effect.void,
  ) {
    const { recipe, spec, limits } = yield* processOf(projectId, input);
    const { recipeRevisionId = null, start = false } = input;
    const unitId = yield* Ids.make("unt");
    const mounts = yield* Effect.forEach(input.mounts ?? [], askedMount, { concurrency: 1 });
    const made = Arr.filter(mounts, ({ create }) => create !== null);
    const ports: ReadonlyArray<Catalog.PortCreate> =
      input.ports ??
      Arr.map(recipe?.ports ?? [], ({ containerPort, protocol, http, exposure }) => ({
        containerPort,
        protocol,
        ...(http || exposure === "http" ? { http: true } : {}),
      }));
    const publishes = ports.some(({ hostPort }) => (hostPort ?? null) !== null);
    // Only a server started at once must find its ports free now; a stopped one is checked at start.
    const inUse = publishes && start ? yield* hostPorts.inUse : undefined;
    const writable = mounts.filter(({ readOnly }) => !readOnly).map(({ volumeId }) => volumeId);
    const writers = yield* readDb.read(
      Submissions.otherWriters(unitId, when(recipe !== undefined, writable)),
    );
    const setsSecret = UnitSpecs.askedVariables(recipe, input).some(({ secret }) => secret);
    const project = { project: projectId };
    const settings = { scope: Access.projectScope(projectId) };
    const checks: ReadonlyArray<Check> = [
      // Whatever its kind, a server without a recipe revision runs what its creator names.
      ...when(recipeRevisionId === null, [{ action: "unit.custom" as const, targets: project }]),
      ...Arr.map(
        Arr.filter(mounts, ({ create }) => create === null),
        ({ volumeId: volume }) => ({ action: "volume.update" as const, targets: { volume } }),
      ),
      ...when(made.length > 0, [{ action: "volume.create" as const, targets: project }]),
      ...when(setsSecret, [{ action: "secret.write" as const, targets: settings }]),
      ...when(publishes, [{ action: "network.write" as const, targets: settings }]),
      ...when(start, [{ action: "power.startNew" as const, targets: project }]),
      ...Arr.map(writers, (unit) => ({ action: "power.restart" as const, targets: { unit } })),
    ];
    const creating = { volumes: Arr.map(made, ({ volumeId }) => volumeId) };
    const steps: ReadonlyArray<StepDefinitions.StepDefinition> = [
      ...(spec === null
        ? []
        : [
            {
              tag: UNIT_STEPS.process,
              input: { unitId, spec, recipeRevisionId, workerImage, creating },
            },
          ]),
      ...Submissions.prepareAll(unitId, mounts, input.kind === "game", workerImage),
      ...(recipe === undefined || recipeRevisionId === null
        ? []
        : Submissions.recipeRun({ unitId, recipeRevisionId, workerImage }, recipe, "install")),
      ...when<StepDefinitions.StepDefinition>(start, [
        { tag: UNIT_STEPS.restart, input: { unitId, mode: "start" } },
      ]),
    ];
    const runs = start || (recipe?.install ?? []).length > 0;

    const write = Effect.fn("UnitCreation.write")(function* (operationId: Ids.OperationId | null) {
      const now = yield* Clock.currentTimeMillis;
      if (recipe !== undefined) yield* Submissions.refuseNewWriters(unitId, writable, writers);
      const owner = yield* fetchProject(projectId);
      const recipeId =
        recipeRevisionId === null ? null : yield* UnitSpecs.recipeIdOf(recipeRevisionId);
      if (recipeId !== null) yield* refuseUnallowedRecipe(owner.organisationId, recipeId);
      yield* insertUnit(principal, unitId, owner, { ...input, recipeId, limits });
      const volumes = recipe?.volumes ?? [];
      const attached = yield* attachAll(owner, unitId, mounts, volumes, spec?.user, now);
      const located = yield* fetchUnit(unitId);
      for (const port of ports) yield* insertPort(located, port, { nodePorts, inUse });
      const variables = yield* UnitSpecs.unitVariables(secrets, owner, recipe, input);
      for (const variable of variables)
        yield* writeVariable({ kind: "unit", id: unitId }, variable);
      if (recipe !== undefined) {
        yield* UnitSpecs.refuseMisfit(unitId, recipe);
        yield* UnitSpecs.refuseUnpublishedPorts(unitId, recipe);
        yield* mutateInTx(
          unitId,
          Effect.flatMap(UnitSpecs.recipeFiles(unitId, recipe), (files) => writeFiles(files, now)),
        );
      }
      yield* mutateInTx(unitId, refuseSharedPlaces(unitId));
      if (runs && operationId !== null) yield* BudgetUsage.admitUnit(unitId, limits);
      const { actor: subject } = yield* PrincipalLoader.loadSubject(principal, now);
      const actor = PrincipalLoader.actorKey(subject);
      const entry = { unitId, actor, detail: {}, at: now, operationId };
      const filed = yield* appendHistory({ ...entry, verb: "unit.created" });
      const { revision } = located.unit;
      const about = { ...settings, resourceId: unitId, revision, kind: "unit", now } as const;
      return [resourceChanged(about), ...attached, filed];
    });

    // Kept as it was committed: its operation may undo it before it could be read again.
    let created = Option.none<Catalog.Unit>();
    const operationId = yield* save(
      principal,
      {
        action: "unit.create",
        kind: "unit.create",
        unitId,
        request: input,
        checks,
        steps,
        targets: project,
        // The server's own, so that its History and operations show how it was made.
        scope: Access.unitScope(unitId),
        locks: [
          Locks.unitLock(unitId),
          ...Arr.map(mounts, ({ volumeId }) => Locks.volumeLock(volumeId)),
          ...Arr.map(writers, Locks.unitLock),
        ],
        write: Effect.fnUntraced(function* (operation) {
          const events = yield* write(operation);
          created = Option.some((yield* fetchUnit(unitId)).unit);
          return events;
        }),
      },
      ready,
    );
    const unit = Option.isSome(created)
      ? created.value
      : (yield* readDb.read(fetchUnit(unitId), { snapshot: true })).unit;
    const change: Catalog.UnitChange = { unit, operationId };
    return change;
  });
});
