/** Test harness: fake node with one unit mounting a prepared volume (exclusive/shared). */
import { Ids, Runtime } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import type { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as QuotaGuard from "@alloco/runtime/host/QuotaGuard.ts";
import type { WorkerRunner } from "@alloco/runtime/worker/WorkerRunner.ts";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Variables } from "#catalog/Variables.ts";
import type * as Journal from "#ops/Journal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as FileSteps from "./files/FileSteps.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as UnitFiles from "./UnitFiles.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./Volumes.ts";
import * as VolumeSteps from "./VolumeSteps.ts";

export const MiB = 1024 * 1024;
export const VOLUMES = "/srv/alloco/volumes";
const WORKER = "alloco/alloco:1";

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
  UnitFiles.layer({ volumesDir: VOLUMES, workerImage: WORKER, uploadChunkBytes }).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.gen(function* () {
          const volumes = yield* VolumeSteps.VolumeSteps;
          const helpers = yield* FileSteps.steps;
          return { steps: { ...volumes.steps, ...helpers } };
        }),
      ),
    ),
    Layer.provideMerge(
      StorageLayer.layer({
        volumesDir: VOLUMES,
        ...(managedDir === undefined ? {} : { managedDir }),
      }),
    ),
    // No NodeProbe here: the seccomp guard probe passed.
    Layer.provideMerge(
      quotaGuard ?? QuotaGuard.settled(true).pipe(Layer.provideMerge(QuotaGuard.layer)),
    ),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(store),
    Layer.provideMerge(EventBus.layer()),
  );

const zone = (directory: string, options: NodeOptions) =>
  services(TestStore.layer(directory), options).pipe(
    Layer.provideMerge(options.workers ?? TestOps.scriptedWorkers(() => Effect.succeed(QUIET))),
    Layer.provideMerge(FakeHost.layer),
  );

/** The user the scene's server runs as, who owns its volume. */
export const USER = { uid: 1000, gid: 1000 };

type NewVolume = Parameters<Volumes.Volumes["Service"]["create"]>[2];

export const addVolume = (
  { admin, project }: Pick<Scene, "admin" | "project">,
  name: string,
  given: Partial<NewVolume> = {},
) =>
  Volumes.Volumes.use((volumes) =>
    volumes.create(admin, project, {
      name,
      capBytes: 64 * MiB,
      ownerUid: USER.uid,
      ownerGid: USER.gid,
      ...given,
    }),
  );

/** Prepares a volume, and answers its operation once it ended. */
export const prepare = Effect.fn("TestFiles.prepare")(function* (
  admin: Principal,
  volume: VolumeRows.VolumeRecord,
  seed?: VolumeSteps.SeedSource,
) {
  const operation = yield* VolumeSteps.prepare(admin, volume, { workerImage: WORKER, seed });
  return yield* (yield* OperationRunner).awaitOperation(operation);
});

export const mount = (
  unitId: Ids.UnitId,
  volumeId: Ids.VolumeId,
  given: Partial<VolumeMounts.MountRequest> = {},
) =>
  TestStore.write(
    VolumeMounts.attachMount({
      unitId,
      volumeId,
      target: "/data",
      readOnly: false,
      user: USER,
      shareGroupGid: null,
      ...given,
    }),
  );

export const fetchVolume = (id: Ids.VolumeId) =>
  ReadDb.use((readDb) => readDb.read(VolumeRows.fetchVolume(id)));

/** One server, `paper`, mounting a prepared 64 MiB volume at `/data`, on a node already built. */
export const arranged = Effect.fn("TestFiles.arranged")(function* (options: NodeOptions = {}) {
  const { admin, org } = yield* TestAccess.bootstrapped;
  const project = yield* TestAccess.project(org, "games");
  const unit = yield* TestAccess.unit(project, "paper");
  yield* tamper(
    (sql) => sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`,
  );
  yield* Effect.flatMap(FakeEngineControl, (control) => control.addImage(WORKER));
  if (options.softQuota === true) {
    yield* Effect.flatMap(FakeHostControl, (host) => host.setQuotaUnavailable("no project quotas"));
  }
  const shareGroupGid = options.shareGroupGid ?? null;
  const created = yield* addVolume({ admin, project }, "world", { shareGroupGid });
  yield* prepare(admin, created);
  yield* mount(unit, created.id, { shareGroupGid });
  const volume = yield* fetchVolume(created.id);
  const directory = volume.allocation?.directory ?? "";
  const scene: Scene = { admin, org, project, unit, volume, directory };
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

/** Asserts what an effect gives. */
export const gives = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: NoInfer<A>) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual(actual, expected));

/** Asserts part of what a call is refused with. */
export const refuses = <A, E extends object, R>(
  call: Effect.Effect<A, E, R>,
  expected: Readonly<Record<string, unknown>>,
  message?: string,
) => Effect.map(Effect.flip(call), (error) => assert.deepInclude<object>(error, expected, message));

/** Any call of a service that needs nothing more. */
export type Call = Effect.Effect<
  object | string | void,
  { readonly _tag: string; readonly message: string }
>;

/** What the volume holds, as its next measure finds it. */
export const setUsage = Effect.fn("TestFiles.setUsage")(function* (
  directory: string,
  usage: Parameters<(typeof FakeHostControl)["Service"]["setUsage"]>[1],
) {
  yield* (yield* FakeHostControl).setUsage(directory, usage);
  yield* (yield* Host).invalidateDiskUsageCache(directory);
});

export const entryAt = (path: string) => FakeHostControl.use((host) => host.entry(path));

/** A file's text, or what else is at `path`. */
export const textAt = (path: string) =>
  FakeHostControl.use((host) =>
    Effect.map(host.entry(path), (entry) =>
      entry?.type === "file" ? new TextDecoder().decode(entry.content) : entry?.type,
    ),
  );

/** Changes the database as nothing in alloco does. */
export const tamper = (
  edit: (sql: WriteSql["Service"]) => Effect.Effect<unknown, SqlError.SqlError>,
) => TestStore.write(WriteSql.use(edit));

export const setSecret = (admin: Principal, unit: Ids.UnitId, key: string, value: string) =>
  Effect.flatMap(Variables, (variables) =>
    variables.edit(admin, { kind: "unit", id: unit }, [{ op: "set", key, kind: "secret", value }]),
  );

/** What a start of the scene's server fills templates with. */
export const INPUTS = {
  builtins: { organisation: "acme", project: "games", server: "paper", domain: null, ports: [] },
};

export const mountReadOnly = (unit: Ids.UnitId) =>
  tamper((sql) => sql`UPDATE mount SET read_only = 1 WHERE unit_id = ${unit}`);

/** Has an operation hold a volume, as between two of its steps, and answers which. */
export const holdVolume = Effect.fn("TestFiles.holdVolume")(function* (volume: Ids.VolumeId) {
  const operation = yield* Ids.make("op");
  yield* tamper((sql) =>
    Effect.andThen(
      sql`INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
        VALUES (${operation}, 'unit.update', 'system', 'running', 'node', '{"input":null}', 0)`,
      sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
        VALUES (${`vol:${volume}`}, ${operation}, 0)`,
    ),
  );
  return operation;
});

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

const isOperationEnded = Schema.is(OperationEnded);

const decodeOutcome = Schema.decodeUnknownOption(FileSteps.Outcome);

/** The refusal a worker step saved. */
const refusalOf = ({ steps }: Journal.OperationRecord) => {
  const saved = decodeOutcome(steps[0]?.checkpoint.state);
  return Option.isSome(saved) ? saved.value.refusal : null;
};

/**
 * Files as a caller following each worker-backed change to its end meets it: done, or failed
 * with the refusal its operation ended on (`OperationEnded` when there is none to rebuild).
 */
export const settling = Effect.gen(function* () {
  const files = yield* UnitFiles.UnitFiles;
  const operationRunner = yield* OperationRunner;
  const ended = Effect.fn("TestFiles.ended")(function* (record: Journal.OperationRecord) {
    if (record.state === "done") return;
    const refusal = refusalOf(record);
    if (refusal !== null) return yield* refusal;
    const step = Arr.findFirst(record.steps, (each) => each.state === "failed");
    const problem = Option.getOrNull(
      Option.flatMap(step, (failed) => decodeProblem(failed.checkpoint.problem)),
    );
    return yield* OperationEnded.make({ state: record.state, error: record.error, problem });
  });
  const settle = <E>(submitted: Effect.Effect<Ids.OperationId, E>) =>
    submitted.pipe(Effect.flatMap(operationRunner.awaitOperation), Effect.flatMap(ended));
  type Service = UnitFiles.UnitFiles["Service"];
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
