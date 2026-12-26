/** Test harness: fake node with one unit mounting a prepared volume (exclusive/shared). */
import { type Ids, Runtime } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import type { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import type { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as Registries from "#catalog/Registries.ts";
import * as CatalogVariables from "#catalog/VariableService.ts";
import type * as Journal from "#ops/Journal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Verdicts from "./files/FileWorkerVerdicts.ts";
import * as FileSteps from "./files/WorkerSteps.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as Files from "./UnitFilesService.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./VolumeService.ts";

export const MiB = 1024 * 1024;
export const VOLUMES = "/srv/alloco/volumes";
export const WORKER = "alloco/alloco:1";

/** Every worker succeeds, saying so on its result line as the contained worker does. */
export const QUIET = { exitCode: 0, logs: 'alloco-result {"status":"ok"}\n' };

export interface NodeOptions {
  readonly softQuota?: boolean;
  readonly shareGroupGid?: number;
  /** Where managed files outside a volume are kept. */
  readonly managedDir?: string;
  /** Non-final upload part size: 8 MiB, unless set. */
  readonly uploadChunkBytes?: number;
  /** How each worker ends: `QUIET`, unless scripted. */
  readonly workers?: Layer.Layer<Engine | FakeEngineControl | WorkerRunner>;
  /** The quota verdict: a probe that passed, unless given. */
  readonly quotaGuard?: Layer.Layer<QuotaGuard.QuotaGuard>;
}

export interface Scene {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
  readonly project: Ids.ProjectId;
  readonly unit: Ids.UnitId;
  readonly volume: VolumeRows.VolumeRecord;
  readonly directory: string;
}

/** Files and what it stands on, down to `store`: the engine, its workers and the host are left to provide. */
export const services = <ROut, E, RIn>(
  store: Layer.Layer<ROut, E, RIn>,
  { managedDir, uploadChunkBytes, quotaGuard }: NodeOptions = {},
) =>
  Files.layer({ volumesDir: VOLUMES, workerImage: WORKER, uploadChunkBytes }).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.gen(function* () {
          const provisioner = yield* VolumeProvisioner.VolumeProvisioner;
          const helpers = yield* FileSteps.steps;
          return { steps: { ...provisioner.steps, ...helpers } };
        }),
      ),
    ),
    Layer.provideMerge(
      StorageLayer.layer({
        volumesDir: VOLUMES,
        ...(managedDir === undefined ? {} : { managedDir }),
      }),
    ),
    Layer.provideMerge(Registries.layer),
    // No NodeProbe here: the seccomp guard probe passed.
    Layer.provideMerge(
      quotaGuard ?? QuotaGuard.settled(true).pipe(Layer.provideMerge(QuotaGuard.layer)),
    ),
    Layer.provideMerge(CatalogVariables.layer),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(store),
    Layer.provideMerge(EventBus.layer()),
  );

const zone = (directory: string, options: NodeOptions) =>
  services(TestStore.layer(directory), options).pipe(
    Layer.provideMerge(options.workers ?? TestOps.scriptedWorkers(() => Effect.succeed(QUIET))),
    Layer.provideMerge(FakeHost.layer),
  );

/** One server, `paper`, mounting a prepared 64 MiB volume at `/data`, on a node already built. */
export const arranged = Effect.fn("TestFiles.arranged")(function* (options: NodeOptions = {}) {
  const { admin, org } = yield* TestAccess.bootstrapped;
  const project = yield* TestAccess.project(org, "games");
  const unit = yield* TestAccess.unit(project, "paper");
  const commits = yield* CommitCoordinator;
  yield* commits.commit(
    WriteSql.use((sql) =>
      Effect.as(sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`, {
        result: undefined,
      }),
    ),
  );
  yield* Effect.flatMap(FakeEngineControl, (control) => control.addImage(WORKER));
  if (options.softQuota === true) {
    yield* Effect.flatMap(FakeHostControl, (host) => host.setQuotaUnavailable("no project quotas"));
  }
  const shareGroupGid = options.shareGroupGid ?? null;
  const volumes = yield* Volumes.Volumes;
  const created = yield* volumes.create(admin, project, {
    name: "world",
    capBytes: 64 * MiB,
    ownerUid: 1000,
    ownerGid: 1000,
    shareGroupGid,
  });
  const operationRunner = yield* OperationRunner;
  const prepared = yield* VolumeProvisioner.prepare(admin, created, { workerImage: WORKER });
  yield* operationRunner.awaitOperation(prepared);
  yield* commits.commit(
    Effect.map(
      VolumeMounts.attachMount({
        unitId: unit,
        volumeId: created.id,
        target: "/data",
        readOnly: false,
        user: { uid: 1000, gid: 1000 },
        shareGroupGid,
      }),
      (result) => ({ result }),
    ),
  );
  const readDb = yield* ReadDb;
  const volume = yield* readDb.read(VolumeRows.fetchVolume(created.id));
  const scene: Scene = {
    admin,
    org,
    project,
    unit,
    volume,
    directory: volume.allocation?.directory ?? "",
  };
  return scene;
});

export const onNode = Effect.fn("TestFiles.onNode")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  options: NodeOptions = {},
) {
  const directory = yield* TestStore.dataDir;
  return yield* Effect.flatMap(arranged(options), test).pipe(
    TestStore.boot(zone(directory, options)),
  );
});

export const mountReadOnly = (unit: Ids.UnitId) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      WriteSql.use((sql) =>
        Effect.as(sql`UPDATE mount SET read_only = 1 WHERE unit_id = ${unit}`, {
          result: undefined,
        }),
      ),
    ),
  );

/** A Files operation that ended other than done, with no refusal of its own to rebuild. */
class OperationEnded extends Schema.TaggedError<OperationEnded>()("OperationEnded", {
  state: Schema.String,
  error: Schema.NullOr(Schema.String),
  problem: Schema.NullOr(Runtime.OperationProblem),
}) {
  override get message() {
    return this.error ?? this.state;
  }
}

export const isOperationEnded = Schema.is(OperationEnded);

const decodeHelper = Schema.decodeUnknownEffect(Schema.Struct({ input: FileSteps.HelperInput }));
const decodeArchive = Schema.decodeUnknownEffect(Schema.Struct({ input: FileSteps.ArchiveInput }));
const decodeHelperResult = Schema.decodeUnknownEffect(Verdicts.HelperResult);
const decodeArchiveOutcome = Schema.decodeUnknownEffect(Verdicts.ArchiveOutcome);

/** The refusal a worker step recorded, rebuilt exactly from its outcome and paths. */
const refusalOf = Effect.fn("TestFiles.refusalOf")(function* (record: Journal.OperationRecord) {
  const step = record.steps[0];
  if (step === undefined || step.checkpoint.state === undefined) return undefined;
  if (step.tag === FileSteps.HELPER_STEP) {
    const { input } = yield* decodeHelper(step.checkpoint);
    const result = yield* decodeHelperResult(step.checkpoint.state);
    return Verdicts.helperRefusal(result, input.shown);
  }
  if (step.tag === FileSteps.ARCHIVE_STEP) {
    const { input } = yield* decodeArchive(step.checkpoint);
    const outcome = yield* decodeArchiveOutcome(step.checkpoint.state);
    return Verdicts.archiveRefusal(input.volumeId, outcome, input.shown);
  }
  return undefined;
}, Effect.orDie);

/**
 * Files as a caller following each worker-backed change to its end meets it: done, or failed
 * with the refusal its operation ended on (`OperationEnded` when there is none to rebuild).
 */
export const settling = Effect.gen(function* () {
  const files = yield* Files.Files;
  const operationRunner = yield* OperationRunner;
  const ended = Effect.fn("TestFiles.ended")(function* (record: Journal.OperationRecord) {
    if (record.state === "done") return;
    const refusal = yield* refusalOf(record);
    if (refusal !== undefined) return yield* refusal;
    const step = Arr.findFirst(record.steps, (each) => each.state === "failed");
    const problem = Option.getOrNull(
      Option.flatMap(step, (failed) => decodeProblem(failed.checkpoint.problem)),
    );
    return yield* OperationEnded.make({ state: record.state, error: record.error, problem });
  });
  const settle = <E>(submitted: Effect.Effect<Ids.OperationId, E>) =>
    submitted.pipe(Effect.flatMap(operationRunner.awaitOperation), Effect.flatMap(ended));
  type Service = Files.Files["Service"];
  return {
    ...files,
    rename: (...args: Parameters<Service["rename"]>) => settle(files.rename(...args)),
    remove: (...args: Parameters<Service["remove"]>) => settle(files.remove(...args)),
    extractArchive: (...args: Parameters<Service["extractArchive"]>) =>
      settle(files.extractArchive(...args)),
    compressArchive: (...args: Parameters<Service["compressArchive"]>) =>
      settle(files.compressArchive(...args)),
    completeUpload: (...args: Parameters<Service["completeUpload"]>) =>
      settle(files.completeUpload(...args)),
  };
});

const decodeProblem = Schema.decodeUnknownOption(Runtime.OperationProblem);

/** What a refusal says: a settled operation's problem code, or the error's own tag. */
export const endedWith = (error: { readonly _tag: string }) =>
  isOperationEnded(error)
    ? error.problem === null
      ? `${error.state}: ${error.error ?? ""}`
      : "code" in error.problem
        ? error.problem.code
        : error.problem._tag
    : error._tag;
