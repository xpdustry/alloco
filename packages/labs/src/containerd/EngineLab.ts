import { Ownership } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as Grpc from "@alloco/runtime/engine/containerd/Grpc.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineError } from "@alloco/runtime/engine/EngineErrors.ts";
import type {
  AttachSession,
  ContainerId,
  OutputChunk,
  RuntimeContainer,
} from "@alloco/runtime/engine/EngineTypes.ts";
import * as KnownSecrets from "@alloco/runtime/engine/KnownSecrets.ts";
import * as EngineLive from "@alloco/runtime/engine/LiveEngine.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

export const MiB = 1024 * 1024;
export const CTR = "ctr --namespace alloco";
export const ALPINE = "docker.io/library/alpine:3.22";
/** Many layers, and a `redis` user the first ones do not have. */
export const REDIS = "docker.io/library/redis:8-alpine";
/** On a filesystem with project quotas, like containerd's own. */
const DISK = "/srv/alloco/lab";
const RUN = "/run/alloco-lab";

export const optionsFor = (installation: string): EngineLive.Options => ({
  installation,
  engineDir: `${DISK}/${installation}/engine`,
  stateDir: `${RUN}/${installation}`,
  initPath: "/usr/bin/catatonit",
  hostPorts: [{ protocol: "tcp", port: 80 }],
});

export const OPTIONS = optionsFor(`lab-${Crypto.randomHex(4)}`);
export const STATE = OPTIONS.stateDir;
export const VOLUMES = `${DISK}/${OPTIONS.installation}/volumes`;

export const Live = EngineLive.layer(OPTIONS).pipe(
  Layer.provide(KnownSecrets.layerNone),
  Layer.provideMerge(Logger.silent),
  Layer.provideMerge(Host.layer()),
  Layer.provideMerge(BunServices.layer),
);

export const FAULTY = optionsFor(`${OPTIONS.installation}-faulty`);

type Fault =
  | "refused"
  | "answer lost"
  | Deferred.Deferred<void>
  | { readonly sent: Deferred.Deferred<void> };

export const withFaults = Effect.fnUntraced(function* <A, E, R>(
  use: (faults: Map<string, Fault>) => Effect.Effect<A, E, R>,
) {
  const real = yield* Grpc.connect(Grpc.DEFAULT_SOCKET);
  const faults = new Map<string, Fault>();
  const call: Grpc.Connection["call"] = (method, request, ask) =>
    Effect.suspend(() => {
      const fault = faults.get(method.path);
      const answer = real.call(method, request, ask);
      if (fault === undefined) return answer;
      if (typeof fault !== "string") {
        if ("sent" in fault)
          return Effect.gen(function* () {
            const pending = yield* Effect.forkChild(answer, { startImmediately: true });
            yield* Deferred.succeed(fault.sent, undefined);
            return yield* Fiber.join(pending);
          });
        return Effect.andThen(Deferred.succeed(fault, undefined), Effect.never);
      }
      const failure = EngineError.make({ operation: ask.operation, detail: "injected" });
      return fault === "refused" ? failure : Effect.andThen(answer, failure);
    });
  const engine = yield* Layer.build(
    EngineLive.layerOver(FAULTY, Effect.succeed({ ...real, call })).pipe(
      Layer.provide(KnownSecrets.layerNone),
    ),
  );
  return yield* Effect.provide(use(faults), engine);
});

export const sh = Effect.fnUntraced(function* (script: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.map(spawner.string(ChildProcess.make("sh", ["-c", script])), Str.trim);
}, Effect.orDie);

type ServerSpec = Extract<RuntimeContainer, { readonly kind: "server" }>;

export const serverSpec = (script: string, changes: Partial<ServerSpec> = {}): ServerSpec => ({
  kind: "server",
  name: `lab-${Crypto.randomHex(6)}`,
  image: ALPINE,
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  entrypoint: ["sh", "-c", script],
  resources: { cpuMillis: 1000, memoryBytes: 256 * MiB },
  network: { mode: "none" },
  streamsOutput: true,
  ...changes,
});

export const ROOT = { uid: Ownership.containerUid(0), gid: Ownership.containerGid(0) };

export const create = Effect.fnUntraced(function* (spec: RuntimeContainer) {
  const engine = yield* Engine;
  const pulled = engine.createContainer(spec).pipe(
    Effect.catchIf(
      (error) => error._tag === "EngineNotFound" && error.kind === "image",
      () => Effect.andThen(engine.pullImage(spec.image), engine.createContainer(spec)),
    ),
  );
  return yield* Effect.acquireRelease(pulled, (id) =>
    engine
      .removeContainer(id, { force: true })
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }), Effect.orDie),
  );
});

const decoder = new TextDecoder();
export const textOn = (chunks: ReadonlyArray<OutputChunk>, stream: OutputChunk["stream"]) =>
  Str.trim(
    Arr.join(
      Arr.map(
        Arr.filter(chunks, (chunk) => chunk.stream === stream),
        ({ chunk }) => decoder.decode(chunk),
      ),
      "",
    ),
  );

export const started = Effect.fnUntraced(function* (id: ContainerId) {
  const engine = yield* Engine;
  const session: AttachSession = yield* engine.attach(id);
  const output = yield* Background.forkScoped(Stream.runCollect(session.output));
  yield* engine.startContainer(id);
  return { session, output };
});

export const run = Effect.fnUntraced(function* (spec: RuntimeContainer) {
  const engine = yield* Engine;
  const id = yield* create(spec);
  const { output } = yield* started(id);
  const { exitCode } = yield* engine.waitContainer(id);
  const chunks = yield* Fiber.join(output);
  return { id, exitCode, stdout: textOn(chunks, "stdout"), stderr: textOn(chunks, "stderr") };
}, Effect.scoped);

export const eventually = <A, E, R>(ask: Effect.Effect<A, E, R>, right: (answer: A) => boolean) =>
  ask.pipe(
    Effect.filterOrFail(right, () => "not yet"),
    Bounded.retry({ times: 400, schedule: Schedule.spaced("50 millis") }),
    Effect.orDie,
  );

export const yields = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) =>
  Effect.map(effect, (found) => assert.deepStrictEqual(found, expected));

export const refuses = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
  tag: E["_tag"],
) => Effect.map(Effect.flip(effect), (error) => assert.strictEqual(error._tag, tag));

export const stateOf = Effect.fnUntraced(function* (id: ContainerId) {
  const engine = yield* Engine;
  return yield* Effect.map(engine.inspectContainer(id), ({ state }) => state);
});

export const exec = Effect.fnUntraced(function* (id: ContainerId, script: string) {
  const engine = yield* Engine;
  const session = yield* engine.exec(id, { cmd: ["sh", "-c", script] });
  const chunks = yield* Stream.runCollect(session.output);
  const state = yield* eventually(session.inspect, ({ exitCode }) => exitCode !== null);
  return {
    exitCode: state.exitCode,
    stdout: textOn(chunks, "stdout"),
    stderr: textOn(chunks, "stderr"),
  };
}, Effect.scoped);

export const until = (output: Stream.Stream<OutputChunk, unknown>, expected: string) =>
  output.pipe(
    Stream.scan(
      () => "",
      (seen, { chunk }) => seen + decoder.decode(chunk),
    ),
    Stream.takeUntil((seen) => seen.includes(expected)),
    Stream.runLast,
    Effect.timeout("20 seconds"),
    Effect.orDie,
  );
