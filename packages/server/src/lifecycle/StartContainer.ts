/**
 * Pre-start container reconciliation: creates the project bridge on first use, verifies mounted
 * volumes are prepared and present, renders bind-mounted managed files, and replaces the unit's
 * container whenever it no longer matches the desired spec.
 */
import type { Ids } from "@alloco/contract";
import { variableOf, type Recipe } from "@alloco/contract/recipe-format";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import { ipv6NetworkOf } from "#catalog/AddressPool.ts";
import { primaryDomain } from "#catalog/Domains.ts";
import * as Environment from "#catalog/Environment.ts";
import { networkOf } from "#catalog/Projects.ts";
import { Registries } from "#catalog/Registries.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { Engine } from "#engine/Engine.ts";
import { EngineConflict } from "#engine/Errors.ts";
import * as Hardening from "#engine/Hardening.ts";
import { Label, objectName } from "#engine/Labels.ts";
import type { ContainerInspect, EngineShape, Mount, NetworkAttachment } from "#engine/Objects.ts";
import { ContainerId as ContainerIdSchema } from "#engine/Objects.ts";
import { inspectUnitContainer, namedFor } from "#engine/UnitContainer.ts";
import { isPresent, VolumeLost } from "#engine/VolumePresence.ts";
import { Host } from "#host/Host.ts";
import { hasPublicIpv6 } from "#host/Results.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import * as Templates from "#storage/Templates.ts";
import type { TemplateInputs } from "#storage/TemplateSources.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Conflict } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Secrets } from "#store/Secrets.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { NodeProbe } from "./NodeProbe.ts";
import { recipeOfSpec } from "./RecipeRevisions.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";

/**
 * The variables `recipe` means to be left unset: neither required nor given a default or a
 * generated value. One that has a value by design stops the start when unset, as an undeclared
 * name does.
 */
export const optionalVariables = (recipe: Pick<Recipe, "variables">): ReadonlySet<string> =>
  new Set(
    Arr.filterMap(Object.entries(recipe.variables), ([name, variable]) =>
      !variable.required && variable.default === undefined && variable.generate === undefined
        ? Result.succeed(name)
        : Result.failVoid,
    ),
  );

export const templateInputs = Effect.fn("StartContainer.templateInputs")(function* (
  inputs: ContainerSpec.SpecInputs,
) {
  const domain = yield* primaryDomain(inputs.unit.facts.unitId);
  const recipe = yield* recipeOfSpec(inputs.specId);
  // Older units could inherit a plain project value for a recipe secret.
  if (Option.isSome(recipe)) {
    for (const { key, value } of inputs.variables) {
      if (value.kind === "value" && variableOf(recipe.value, key)?.secret === true) {
        return yield* Conflict.make({
          code: "unit_not_startable",
          detail: `Set ${key} as a secret before starting this server.`,
        });
      }
    }
  }
  const declared = Option.match(recipe, { onNone: () => [], onSome: (found) => found.ports });
  const published = (port: (typeof declared)[number]) =>
    Arr.findFirst(
      inputs.ports,
      (row) =>
        row.container_port === port.containerPort &&
        row.protocol === port.protocol &&
        row.host_port !== null,
    ).pipe(Option.flatMap((row) => Option.fromNullishOr(row.host_port)));
  const ports = Record.fromEntries(
    Arr.filterMap(declared, (port) =>
      published(port).pipe(
        Option.map((hostPort) => [Templates.portKey(port.name), hostPort] as const),
        Result.fromOption(() => undefined),
      ),
    ),
  );
  const unpublished = Record.fromEntries(
    Arr.filterMap(declared, (port) =>
      Option.isSome(published(port))
        ? Result.failVoid
        : Result.succeed([
            Templates.portKey(port.name),
            `${port.name} (${port.containerPort}/${port.protocol})`,
          ] as const),
    ),
  );
  const templates: TemplateInputs = {
    builtins: {
      server: inputs.unit.name,
      project: inputs.unit.projectName,
      domain,
      url: domain === null || Str.startsWith("*.")(domain) ? null : `https://${domain}`,
      ports,
      unpublished,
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
  const pending = Arr.filter(mounts, (mount) => !mount.prepared);
  return pending.length === 0
    ? Option.none()
    : Option.some(
        `${Arr.join(
          Arr.map(pending, (mount) => `${mount.volumeId} (at ${mount.target})`),
          ", ",
        )} ${pending.length === 1 ? "is" : "are"} not prepared yet: prepare the volume before starting the server.`,
      );
};

/** Rejects starting if any mounted volume is unprepared so Docker never auto-creates an unmanaged volume. */
export const requirePrepared = (inputs: ContainerSpec.SpecInputs) =>
  Option.match(unprepared(inputs.mounts), {
    onNone: () => Effect.void,
    onSome: (reason) => Effect.fail(Conflict.make({ code: "unit_not_startable", detail: reason })),
  });

/** Rejects starting if any mounted engine volume is missing so Docker never silently recreates it empty. */
export const requirePresent = Effect.fn("StartContainer.requirePresent")(function* (
  engine: EngineShape,
  inputs: ContainerSpec.SpecInputs,
) {
  for (const mount of inputs.mounts) {
    const name = mount.engineVolume ?? objectName(engine.installation, mount.volumeId);
    if (!(yield* isPresent(engine, name, mount.volumeId))) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: `${VolumeLost.make({ engineVolume: name, volumeId: mount.volumeId }).message}: restore it from a backup or detach it before starting the server.`,
      });
    }
  }
});

/** Checks that `container` is still attached to its expected bridge (guards against manual `docker network disconnect`). */
const onItsNetwork = (
  container: Pick<ContainerInspect, "networks">,
  spec: { readonly network: NetworkAttachment },
) => spec.network.mode !== "bridge" || Object.hasOwn(container.networks, spec.network.network);

const RECONCILE_ATTEMPTS = 3;

export const make = Effect.fn("StartContainer.make")(function* (usernsRemapOffset: number) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const engine = yield* Engine;
  const host = yield* Host;
  const probe = yield* NodeProbe;
  const secrets = yield* Secrets;
  const managed = yield* ManagedFiles;
  const registries = yield* Registries;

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
    const base = networkOf(unit.subnet);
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
        gateway: `${base}.1`,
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
    const { server, project, domain, url, ports } = templates.builtins;
    const defaults = {
      ALLOCO_SERVER: server,
      ALLOCO_PROJECT: project,
      ...(domain === null ? {} : { ALLOCO_DOMAIN: domain }),
      ...(url === null ? {} : { ALLOCO_URL: url }),
      ...Record.fromEntries(
        Arr.map(
          Record.toEntries(ports),
          ([key, port]) => [Templates.portBuiltin(key), String(port)] as const,
        ),
      ),
    };
    const env = yield* ContainerSpec.requireEnv(
      inputs.variables,
      opened,
      inputs.spec.env,
      defaults,
    );
    const materialized = yield* managed.materialize(unitId, templates, {
      uid: inputs.spec.user.uid,
      gid: inputs.spec.user.gid,
      usernsRemapOffset,
    });
    const spec = ContainerSpec.build(inputs, {
      installation: engine.installation,
      managed: Arr.map(materialized, (file): Mount => file.mount),
      env,
      ipv6,
    });
    const sources = Arr.map(materialized, (file) => file.mount.source);
    return { spec, hash: Hardening.specHash(spec), sources };
  });

  const recordContainer = Effect.fn("StartContainer.recordContainer")(function* (
    unitId: Ids.UnitId,
    containerId: string,
    made: { readonly specId: Ids.SpecId; readonly config: string } | null | "kept",
    config?: string,
  ) {
    yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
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

  /**
   * Creates the container, pulling its pinned digest first if missing (e.g. after restore or manual
   * prune) with the project's organisation's registry credentials.
   */
  const create = (project: Ids.ProjectId, built: Built) =>
    engine.createContainer(built.spec).pipe(
      Effect.catchTags({
        EngineNotFound: (missing) =>
          missing.kind === "image"
            ? registries.authFor(project, built.spec.image).pipe(
                Effect.flatMap((auth) => engine.pullImage(built.spec.image, auth)),
                Effect.andThen(engine.createContainer(built.spec)),
              )
            : Effect.fail(missing),
      }),
    );

  const replace = Effect.fn("StartContainer.replace")(function* (
    inputs: ContainerSpec.SpecInputs,
    found: Option.Option<ContainerInspect>,
    built: Built,
  ) {
    yield* ensureNetwork(inputs.unit);
    if (Option.isSome(found)) {
      yield* engine
        .removeContainer(found.value.id)
        .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
    }
    return yield* create(inputs.unit.facts.projectId, built);
  });

  const reconcileOnce = Effect.fn("StartContainer.reconcileOnce")(function* (
    inputs: ContainerSpec.SpecInputs,
    config: string,
    desired: Effect.Effect<Built, Effect.Error<ReturnType<typeof buildDesired>>>,
    retry: boolean,
  ) {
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
          )} also claims server ${facts.unitId}'s name: remove the copy with docker rm -f before starting`,
        });
      }
    }
    const recorded = Option.isSome(kept)
      ? kept.value.id
      : yield* replace(inputs, found, built).pipe(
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
    // Read inputs and config fingerprint in one snapshot so they describe the exact same state.
    const [inputs, config] = yield* readDb.read(
      Effect.all([ContainerSpec.readInputs(unitId, "desired"), UnitConfig.fingerprint(unitId)], {
        concurrency: 1,
      }),
    );
    yield* requirePrepared(inputs);
    yield* requirePresent(engine, inputs);
    const desired = yield* Effect.cached(buildDesired(unitId, inputs));
    for (let attempt = 1; ; attempt += 1) {
      const done = yield* reconcileOnce(inputs, config, desired, attempt < RECONCILE_ATTEMPTS);
      if (Option.isSome(done)) return done.value;
    }
  });

  return { ensureNetwork, inspectRecorded, recordContainer, reconcileSpec };
});
