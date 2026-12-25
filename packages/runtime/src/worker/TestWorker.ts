import { Ids } from "@alloco/contract";
import { type Databases, resolveUserWith } from "@alloco/worker/PasswdUsers.ts";
import { JOBS } from "@alloco/worker/WorkerJobs.ts";
import { Refused } from "@alloco/worker/WorkerRefusals.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import type { Resolved } from "#engine/ContainerPolicy.ts";
import { Engine } from "#engine/Engine.ts";
import type { ContainerId } from "#engine/EngineTypes.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";

import * as AllocoWorker from "./AllocoWorker.ts";
import * as WorkerRunner from "./WorkerRunner.ts";

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(AllocoWorker.Result));
const decodeJob = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const resultLine = (result: AllocoWorker.Result) =>
  Effect.orDie(
    Effect.map(encodeResult(result), (line) => `${AllocoWorker.RESULT_PREFIX}${line}\n`),
  );

const SeedJob = Schema.Struct({ path: Schema.String, optional: Schema.Boolean });
const decodeSeed = Schema.decodeUnknownEffect(Schema.fromJsonString(SeedJob));
const decodeResolveUser = Schema.decodeUnknownEffect(Schema.fromJsonString(JOBS["resolve-user"]));

const imageOf = (resolved: Resolved) =>
  Option.map(
    Arr.findFirst(resolved.mounts, (mount) => mount.kind === "image"),
    (mount) => mount.source,
  );

const seeded = Effect.fn("TestWorker.seeded")(function* (resolved: Resolved, input: string) {
  const job = yield* Effect.orDie(decodeSeed(input));
  const image = imageOf(resolved);
  const control = yield* FakeEngine.FakeEngineControl;
  const holds = Option.isSome(image) && (yield* control.imageHolds(image.value, job.path));
  return yield* resultLine(
    holds || job.optional
      ? { status: "ok", seeded: holds }
      : { status: "refused", detail: "the seed path is not in the image" },
  );
});

const resolution = (raw: string, read: Databases): AllocoWorker.Result => {
  try {
    return { status: "ok", user: resolveUserWith(raw, read) };
  } catch (error) {
    if (error instanceof Refused) return { status: "refused", detail: error.detail };
    throw error;
  }
};

const resolvedUser = Effect.fn("TestWorker.resolvedUser")(function* (
  resolved: Resolved,
  input: string,
) {
  const job = yield* Effect.orDie(decodeResolveUser(input));
  const image = Option.getOrElse(imageOf(resolved), () => "");
  const control = yield* FakeEngine.FakeEngineControl;
  const passwd = yield* control.imageFile(image, "/etc/passwd");
  const group = yield* control.imageFile(image, "/etc/group");
  const files = { "/etc/passwd": passwd, "/etc/group": group };
  return yield* resultLine(resolution(job.user, (path) => Option.getOrElse(files[path], () => "")));
});

const succeeded = Effect.fn("TestWorker.succeeded")(function* (resolved: Resolved) {
  if (!AllocoWorker.isWorker(resolved.process.entrypoint)) return "";
  const [job, input = ""] = resolved.process.cmd ?? [];
  if (job === "seed") return yield* seeded(resolved, input);
  if (job === "resolve-user") return yield* resolvedUser(resolved, input);
  return yield* resultLine({ status: "ok" });
});

export const jobOf = (resolved: Resolved) => {
  const [job = "", input = "null"] = resolved.process.cmd ?? [];
  const worker = AllocoWorker.isWorker(resolved.process.entrypoint);
  return worker
    ? Effect.orDie(Effect.map(decodeJob(input), (decoded) => ({ job, input: decoded })))
    : Effect.succeed({ job: "", input: null });
};

/** `WorkerRunner` over `FakeEngine` that pushes started container IDs to `starts`; containers matching `survives` ignore stop and kill. */
export const layer = (
  starts: Queue.Queue<ContainerId>,
  survives: (id: ContainerId) => boolean = () => false,
) =>
  WorkerRunner.layer.pipe(
    Layer.provideMerge(
      Layer.effect(
        Engine,
        Effect.map(Engine, (engine) =>
          Engine.of({
            ...engine,
            startContainer: (id) =>
              Effect.tap(engine.startContainer(id), () => Queue.offer(starts, id)),
            stopContainer: (id, stop) =>
              survives(id) ? Effect.void : engine.stopContainer(id, stop),
            killContainer: (id, signal) =>
              survives(id) ? Effect.void : engine.killContainer(id, signal),
          }),
        ),
      ),
    ),
    Layer.provideMerge(FakeEngine.layer()),
  );

export const addImage = (ref: string) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) => control.addImage(ref));

export const VOLUME = Ids.VolumeId.make("vol_01jz0000000000000000000000");

export const engineVolume = (name: string, operation?: Ids.OperationId) =>
  Effect.flatMap(Engine, (engine) =>
    engine
      .createVolume({
        name,
        kind: operation === undefined ? "volume" : "recipe-volume",
        labels:
          operation === undefined ? { [Label.volume]: VOLUME } : { [Label.operation]: operation },
      })
      .pipe(Effect.orDie, Effect.asVoid),
  );

export const finish = Effect.fn("TestWorker.finish")(function* (containerId: ContainerId) {
  const control = yield* FakeEngine.FakeEngineControl;
  const created = yield* control.created;
  const found = Arr.findFirst(created, (candidate) => candidate.id === containerId);
  const said = Option.isSome(found) ? yield* succeeded(found.value.resolved) : "";
  if (said !== "") yield* print(containerId, said);
  yield* exit(containerId, 0);
});

export const exit = (containerId: ContainerId, exitCode: number) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    control.exit(containerId, { exitCode }),
  );

export const print = (containerId: ContainerId, text: string) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    control.appendLogs(containerId, [{ stream: "stdout", chunk: new TextEncoder().encode(text) }]),
  );

export const vanish = (containerId: ContainerId) =>
  Effect.flatMap(Engine, (engine) => engine.removeContainer(containerId, { force: true }));

export const created = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(
    control.created,
    Arr.map(({ id }) => id),
  ),
);

export const live = Effect.flatMap(Engine, (engine) =>
  Effect.map(
    engine.listContainers(),
    Arr.map((container) => container.id),
  ),
);

export const disconnect = Effect.flatMap(
  FakeEngine.FakeEngineControl,
  (control) => control.disconnect,
);

export const reconnect = Effect.flatMap(
  FakeEngine.FakeEngineControl,
  (control) => control.reconnect,
);

export interface Outcome {
  readonly exitCode: number;
  readonly logs: string;
}

/** What a scripted worker may do before it ends. */
export interface Running {
  readonly say: (text: string) => Effect.Effect<void>;
  /** Waits until a compress worker is asked to stop, as the real one hears SIGTERM. */
  readonly stopAsked: Effect.Effect<void>;
}

/** Auto-drives started worker containers side by side using `decide`, appending an ok result line for exit-0 contained workers without one. */
export const scripted = <R>(
  decide: (resolved: Resolved, running: Running) => Effect.Effect<Outcome, never, R>,
) => {
  const run = Effect.fn("TestWorker.scriptedRun")(function* (id: ContainerId) {
    const control = yield* FakeEngine.FakeEngineControl;
    const created = yield* control.created;
    const found = Arr.findFirst(created, (candidate) => candidate.id === id);
    if (Option.isNone(found)) return yield* Effect.die(`worker ${id} was never created`);
    const kind = found.value.resolved.labels[Label.kind];
    if (kind !== "helper" && kind !== "installer" && kind !== "builder") return;
    if (found.value.resolved.process.cmd?.[0] === "compress") yield* control.ignoreStopSignal(id);
    const outcome = yield* decide(found.value.resolved, {
      say: (text) =>
        control.writeOutput(id, { stream: "stderr", chunk: new TextEncoder().encode(text) }),
      stopAsked: control.signalled(id),
    });
    const said =
      outcome.exitCode === 0 && Option.isNone(AllocoWorker.resultOf(outcome.logs))
        ? yield* succeeded(found.value.resolved)
        : "";
    yield* control.appendLogs(id, [
      { stream: "stdout", chunk: new TextEncoder().encode(`${outcome.logs}${said}`) },
    ]);
    yield* exit(id, outcome.exitCode);
  });
  return Layer.unwrap(
    Effect.map(Queue.unbounded<ContainerId>(), (starts) =>
      Layer.effectDiscard(
        Queue.take(starts).pipe(
          Effect.flatMap((id) => Effect.forkChild(run(id))),
          Effect.forever,
          Effect.forkScoped,
        ),
      ).pipe(Layer.provideMerge(layer(starts))),
    ),
  );
};
