/** Test harness: fake node with one unit mounting a prepared volume (exclusive/shared, optional remap). */
import { type Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as Registries from "#catalog/Registries.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import type * as Journal from "#ops/Journal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Files from "./Files.ts";
import * as Verdicts from "./files/Verdicts.ts";
import * as FileSteps from "./files/WorkerSteps.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./Volumes.ts";

export const MiB = 1024 * 1024;
const VOLUMES = "/srv/alloco/volumes";
const WORKER = "alloco/alloco:1";

export interface NodeOptions {
  readonly softQuota?: boolean;
  readonly shareGroupGid?: number;
  readonly usernsRemapOffset?: number;
}

export interface Scene {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
  readonly unit: Ids.UnitId;
  readonly volume: VolumeRows.VolumeRecord;
  readonly directory: string;
}

const quiet = () =>
  TestOps.scriptedWorkers(() =>
    Effect.succeed({ exitCode: 0, logs: 'alloco-result {"status":"ok"}\n' }),
  );

const zone = (directory: string, options: NodeOptions) => {
  const remap =
    options.usernsRemapOffset === undefined ? {} : { usernsRemapOffset: options.usernsRemapOffset };
  return Files.layer({ volumesDir: VOLUMES, workerImage: WORKER, ...remap }).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.gen(function* () {
          const provisioner = yield* VolumeProvisioner.VolumeProvisioner;
          const helpers = yield* FileSteps.steps;
          return { steps: { ...provisioner.steps, ...helpers } };
        }),
      ),
    ),
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(StorageLayer.layer({ volumesDir: VOLUMES, ...remap })),
    Layer.provideMerge(Registries.layer),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(
      Secrets.layer.pipe(
        Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
        Layer.provideMerge(TestStore.database(directory)),
      ),
    ),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(quiet()),
    Layer.provideMerge(FakeHost.layer),
  );
};

export const onNode = Effect.fn("TestFiles.onNode")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  options: NodeOptions = {},
) {
  const directory = yield* TestStore.dataDir;
  return yield* Effect.gen(function* () {
    const { admin, org } = yield* TestAccess.bootstrapped;
    const project = yield* TestAccess.project(org, "games");
    const unit = yield* TestAccess.unit(project, "paper");
    const commits = yield* CommitCoordinator;
    yield* commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(
          sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`,
          { result: undefined },
        ),
      ),
    );
    yield* Effect.flatMap(FakeEngineControl, (control) => control.addImage(WORKER));
    if (options.softQuota === true) {
      yield* Effect.flatMap(FakeHostControl, (host) => host.setQuotaUnavailable("no quotas"));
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
    const dir = volume.allocation?.directory ?? "";
    return yield* test({ admin, org, unit, volume, directory: dir });
  }).pipe(TestStore.boot(zone(directory, options)));
});

export const mountReadOnly = (unit: Ids.UnitId) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(sql`UPDATE mount SET read_only = 1 WHERE unit_id = ${unit}`, {
          result: undefined,
        }),
      ),
    ),
  );

/** A Files operation that ended other than done, with no refusal of its own to rebuild. */
export class OperationEnded extends Schema.TaggedError<OperationEnded>()("OperationEnded", {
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
