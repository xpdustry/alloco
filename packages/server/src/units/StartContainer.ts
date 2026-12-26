/**
 * Pre-start container reconciliation: creates the project bridge on first use, verifies mounted
 * volumes are prepared and present, renders bind-mounted managed files, and replaces the unit's
 * container whenever it no longer matches the desired spec.
 */
import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineConflict, EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  ContainerInspect,
  EngineShape,
  NetworkAttachment,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { ContainerId as ContainerIdSchema } from "@alloco/runtime/engine/EngineTypes.ts";
import * as Hardening from "@alloco/runtime/engine/Hardening.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { inspectUnitContainer, namedFor } from "@alloco/runtime/engine/UnitContainer.ts";
import {
  isPrepared,
  preparedMount,
  type PreparedMount,
} from "@alloco/runtime/engine/VolumePresence.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hasPublicIpv6 } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as BuildRows from "#builds/BuildRows.ts";
import { ipv6NetworkOf } from "#catalog/AddressPool.ts";
import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import { Registries } from "#catalog/Registries.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { optionalVariables, unsealedSecret } from "#recipes/RecipeRevisions.ts";
import { recipeOfSpec } from "#recipes/RecipeRevisions.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import type { TemplateInputs } from "#storage/TemplateSources.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { NodeProbe } from "#system/NodeProbe.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { EnginePhase } from "./EnginePhase.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";

export const templateInputs = Effect.fn("StartContainer.templateInputs")(function* (
  inputs: ContainerSpec.SpecInputs,
) {
  const recipe = yield* recipeOfSpec(inputs.specId);
  const unsealed = Option.flatMap(recipe, (found) => unsealedSecret(found, inputs.variables));
  if (Option.isSome(unsealed)) {
    return yield* Conflict.make({
      code: "unit_not_startable",
      detail: `Set ${unsealed.value.key} as a secret before starting this server.`,
    });
  }
  const { unit } = inputs;
  const templates: TemplateInputs = {
    builtins: {
      organisation: unit.organisationName,
      project: unit.projectName,
      server: unit.name,
      domain: yield* Builtins.primaryClaim(unit.facts.unitId),
      ports: Option.match(recipe, {
        onNone: () => [],
        onSome: (found) => Builtins.namedPorts(found.ports, inputs.ports),
      }),
    },
    environment: inputs.environment,
    optional: Option.match(recipe, {
      onNone: () => new Set<string>(),
      onSome: optionalVariables,
    }),
  };
  return templates;
});

const unprepared = (mounts: ReadonlyArray<ContainerSpec.UnitMount>): Option.Option<string> => {
  const pending = Arr.filter(mounts, (mount) => !isPrepared(mount.preparation));
  return pending.length === 0
    ? Option.none()
    : Option.some(
        `${Arr.join(
          Arr.map(pending, (mount) => `${mount.volumeId} (at ${mount.target})`),
          ", ",
        )} ${pending.length === 1 ? "is" : "are"} not prepared yet: prepare the volume before starting the server.`,
      );
};

export const requirePrepared = (inputs: ContainerSpec.SpecInputs) =>
  Option.match(unprepared(inputs.mounts), {
    onNone: () => Effect.void,
    onSome: (reason) => Effect.fail(Conflict.make({ code: "unit_not_startable", detail: reason })),
  });

export const preparedMounts = (engine: EngineShape, inputs: ContainerSpec.SpecInputs) =>
  Effect.forEach(inputs.mounts, (mount) => preparedMount(engine, mount), { concurrency: 1 }).pipe(
    Effect.catchTags({
      VolumeUnprepared: ({ volumeId }) =>
        Conflict.make({
          code: "unit_not_startable",
          detail: `${volumeId} is not prepared yet. Prepare the volume before starting the server.`,
        }),
      VolumeLost: (lost) =>
        Conflict.make({
          code: "unit_not_startable",
          detail: `${lost.message}: restore it from a backup or detach it before starting the server.`,
        }),
    }),
  );

/** Checks that `container` is still attached to its expected bridge (someone may have moved it by hand). */
const onItsNetwork = (
  container: Pick<ContainerInspect, "networks">,
  spec: { readonly network: NetworkAttachment },
) => spec.network.mode !== "bridge" || Object.hasOwn(container.networks, spec.network.network);

const RECONCILE_ATTEMPTS = 3;

export const make = Effect.fn("StartContainer.make")(function* () {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const host = yield* Host;
  const probe = yield* NodeProbe;
  const secrets = yield* Secrets;
  const managed = yield* ManagedFiles;
  const registries = yield* Registries;
  const phase = yield* EnginePhase;

  const nodeIpv6 = Effect.flatMap(probe.capabilities, (capabilities) =>
    Option.match(capabilities, {
      onSome: (found) => Effect.succeed(found.ipv6),
      onNone: () => Effect.map(host.probeIpv6, hasPublicIpv6),
    }),
  );

  const ensureNetwork = Effect.fn("StartContainer.ensureNetwork")(function* (
    unit: ReconcileRows.UnitRow,
  ) {
    const existing = yield* engine.listNetworks({ [Label.project]: unit.facts.projectId });
    if (existing.length > 0) return;
    const ipv6 = (yield* nodeIpv6) ? Option.getOrUndefined(ipv6NetworkOf(unit.subnet)) : undefined;
    yield* engine
      .createNetwork({
        name: ContainerSpec.networkName(engine.installation, unit.facts.projectId),
        kind: "project-network",
        labels: {
          [Label.project]: unit.facts.projectId,
          [Label.organisation]: unit.facts.organisationId,
        },
        subnet: unit.subnet,
        ...(ipv6 === undefined ? {} : { ipv6 }),
      })
      .pipe(
        Effect.catchTags({
          EngineConflict: (conflict) =>
            Effect.flatMap(
              engine.listNetworks({ [Label.project]: unit.facts.projectId }),
              (rechecked) => (rechecked.length > 0 ? Effect.void : Effect.fail(conflict)),
            ),
        }),
      );
  });

  /** Decrypts unit secrets, naming any variable undecryptable by this node's key so it can be reset. */
  const decryptAll = (inputs: ContainerSpec.SpecInputs) =>
    Effect.map(
      Effect.forEach(
        Environment.secretsOf(inputs.variables),
        ({ key, version }) => {
          const unsealable = () =>
            Effect.fail(
              Conflict.make({
                code: "unit_not_startable",
                detail: `The secret ${key} cannot be unsealed with this node's key: set it again, then start.`,
              }),
            );
          return secrets.decryptVersion(version).pipe(
            Effect.map((value) => [version, value] as const),
            Effect.catchTags({ SecretDecryptError: unsealable, SecretNotFound: unsealable }),
          );
        },
        { concurrency: 1 },
      ),
      (pairs) => new Map(pairs),
    );

  /** Project secrets that a variable of the server hides: a managed file can still show them. */
  const hiddenSecrets = Effect.fnUntraced(function* (
    { environment }: ContainerSpec.SpecInputs,
    opened: ReadonlyMap<Ids.SecretVersionId, unknown>,
  ) {
    const versions = Arr.filter(
      Arr.map(Environment.secretsOf(environment.project), ({ version }) => version),
      (version) => !opened.has(version),
    );
    const found = yield* Effect.forEach(
      versions,
      (version) => Effect.option(secrets.decryptVersion(version)),
      { concurrency: 1 },
    );
    return Arr.getSomes(found);
  });

  const inspectRecorded = (containerId: string | null) =>
    containerId === null
      ? Effect.succeedNone
      : engine
          .inspectContainer(ContainerIdSchema.make(containerId))
          .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));

  const buildFresh = Effect.fn("StartContainer.buildFresh")(function* (
    unitId: Ids.UnitId,
    inputs: ContainerSpec.SpecInputs,
    ipv6: boolean,
  ) {
    const opened = yield* decryptAll(inputs);
    const templates = yield* readDb.read(templateInputs(inputs));
    const env = yield* ContainerSpec.requireEnv(
      inputs.variables,
      opened,
      inputs.spec.env,
      Builtins.valuesOf(templates.builtins),
    );
    const materialized = yield* managed.materialize(unitId, templates, {
      uid: inputs.spec.user.uid,
      gid: inputs.spec.user.gid,
    });
    const files = Arr.map(materialized, (file) => file.mount);
    const spec = {
      ...ContainerSpec.build(inputs, {
        installation: engine.installation,
        managed: files,
        env,
        ipv6,
      }),
      alsoSecret: yield* hiddenSecrets(inputs, opened),
    };
    const sources = Arr.map(materialized, (file) => file.mount.source);
    return { spec, hash: Hardening.specHash(spec), sources, files };
  });

  const recordContainer = Effect.fn("StartContainer.recordContainer")(function* (
    unitId: Ids.UnitId,
    containerId: string,
    made: { readonly specId: Ids.SpecId; readonly config: string } | null | "kept",
    config?: string,
  ) {
    yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* made === "kept"
          ? sql`
              UPDATE unit SET applied_container_id = ${containerId},
                applied_config = coalesce(${config ?? null}, applied_config)
              WHERE id = ${unitId}
            `
          : sql`
              UPDATE unit SET applied_container_id = ${containerId},
                applied_spec_id = ${made?.specId ?? null}, applied_config = ${made?.config ?? null},
                applied_limits_json = ${made === null ? null : sql`limits_json`}
              WHERE id = ${unitId}
            `;
        return { result: undefined };
      }),
    );
  });

  const buildDesired = Effect.fn("StartContainer.buildDesired")(function* (
    unitId: Ids.UnitId,
    inputs: ContainerSpec.SpecInputs,
  ) {
    const existing = yield* engine.listNetworks({ [Label.project]: inputs.unit.facts.projectId });
    const ipv6 =
      existing[0] !== undefined
        ? existing[0].ipv6
        : (yield* nodeIpv6) && Option.isSome(ipv6NetworkOf(inputs.unit.subnet));
    return yield* buildFresh(unitId, inputs, ipv6);
  });

  type Built = Effect.Success<ReturnType<typeof buildDesired>>;

  const keeps = (container: ContainerInspect, built: Built) =>
    container.labels[Label.spec] === built.hash &&
    onItsNetwork(container, built.spec) &&
    (container.state.status === "created" || container.state.status === "exited");

  const create = (
    inputs: ContainerSpec.SpecInputs,
    built: Built,
    checked: ReadonlyArray<PreparedMount>,
  ) => {
    const attempt = (volumes: ReadonlyArray<PreparedMount>) =>
      Effect.flatMap(phase.current, (now) =>
        now === "ready"
          ? engine.createContainer({
              ...built.spec,
              mounts: ContainerSpec.sortedMounts([...volumes, ...built.files]),
            })
          : EngineOffline.make({ operation: "create container", cause: now }),
      );
    return attempt(checked).pipe(
      Effect.catchTags({
        EngineNotFound: (missing) => {
          if (missing.kind !== "image") return Effect.fail(missing);
          if (BuildRows.isBuiltDigest(built.spec.image)) {
            return Conflict.make({
              code: "unit_not_startable",
              detail: BuildRows.goneDetail(inputs.spec.image),
            });
          }
          return registries.authFor(inputs.unit.facts.projectId, built.spec.image).pipe(
            Effect.flatMap((auth) => engine.pullImage(built.spec.image, auth)),
            Effect.andThen(preparedMounts(engine, inputs)),
            Effect.flatMap(attempt),
          );
        },
      }),
    );
  };

  const replace = Effect.fn("StartContainer.replace")(function* (
    inputs: ContainerSpec.SpecInputs,
    found: Option.Option<ContainerInspect>,
    built: Built,
    mounts: ReadonlyArray<PreparedMount>,
  ) {
    yield* ensureNetwork(inputs.unit);
    if (Option.isSome(found)) {
      yield* engine
        .removeContainer(found.value.id)
        .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
    }
    return yield* create(inputs, built, mounts);
  });

  const reconcileOnce = Effect.fn("StartContainer.reconcileOnce")(function* (
    inputs: ContainerSpec.SpecInputs,
    config: string,
    desired: Effect.Effect<Built, Effect.Error<ReturnType<typeof buildDesired>>>,
    retry: boolean,
  ) {
    const mounts = yield* preparedMounts(engine, inputs);
    const { facts } = inputs.unit;
    const previous = facts.appliedContainerId;
    const found = yield* inspectUnitContainer(engine, facts.unitId, previous);
    if (Option.isSome(found) && found.value.state.running) {
      const containerId = found.value.id;
      if (containerId !== previous || facts.appliedSpecId === null) {
        const built = yield* desired;
        yield* recordContainer(
          facts.unitId,
          containerId,
          found.value.labels[Label.spec] === built.hash ? { specId: inputs.specId, config } : null,
        );
      }
      return Option.some({ inputs, containerId: String(containerId), running: true });
    }
    const built = yield* desired;
    const kept = Option.filter(found, (container) => keeps(container, built));
    if (Option.isNone(kept)) {
      const labelled = yield* engine.listContainers({
        [Label.unit]: facts.unitId,
        [Label.kind]: "server",
      });
      const currentId = Option.isSome(found) ? found.value.id : null;
      const blockers = Arr.filter(
        labelled,
        (container) =>
          container.id !== currentId &&
          (namedFor(engine.installation, facts.unitId, container.name) ||
            container.name === built.spec.name),
      );
      if (blockers.length > 0) {
        return yield* EngineConflict.make({
          operation: "replace the server's container",
          detail: `${Arr.join(
            Arr.map(blockers, (container) => container.name),
            ", ",
          )} also claims server ${facts.unitId}'s name: remove the copy before starting`,
        });
      }
    }
    const recorded = Option.isSome(kept)
      ? kept.value.id
      : yield* replace(inputs, found, built, mounts).pipe(
          Effect.catchTags({
            EngineConflict: (conflict) => (retry ? Effect.succeed(null) : Effect.fail(conflict)),
          }),
        );
    if (recorded === null) return Option.none();
    if (recorded !== previous || facts.appliedSpecId !== inputs.specId) {
      yield* recordContainer(facts.unitId, recorded, { specId: inputs.specId, config });
      yield* managed.pruneSources(facts.unitId, built.sources);
    } else {
      yield* recordContainer(facts.unitId, recorded, "kept", config);
    }
    return Option.some({ inputs, containerId: String(recorded), running: false });
  });

  /**
   * Keeps the unit's container if it is running or matches the desired spec on its bridge;
   * otherwise replaces it without force-removing (re-reading if started concurrently).
   */
  const reconcileSpec = Effect.fn("StartContainer.reconcileSpec")(function* (unitId: Ids.UnitId) {
    const [inputs, config] = yield* readDb.read(
      Effect.all([ContainerSpec.readInputs(unitId, "desired"), UnitConfig.fingerprint(unitId)], {
        concurrency: 1,
      }),
      { snapshot: true },
    );
    yield* requirePrepared(inputs);
    const desired = yield* Effect.cached(buildDesired(unitId, inputs));
    // oxlint-disable-next-line alloco/no-span-around-loop -- ends by RECONCILE_ATTEMPTS: the last attempt always settles.
    for (let attempt = 1; ; attempt += 1) {
      const done = yield* reconcileOnce(inputs, config, desired, attempt < RECONCILE_ATTEMPTS);
      if (Option.isSome(done)) return done.value;
    }
  });

  return { ensureNetwork, inspectRecorded, recordContainer, reconcileSpec };
});
