import { FileMode } from "@alloco/contract";
import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import * as Logger from "@alloco/core/observability/Logger.ts";
import * as TestRegistry from "@alloco/runtime/engine/containerd/TestRegistry.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as EngineLive from "@alloco/runtime/engine/LiveEngine.ts";
import * as TestConformance from "@alloco/runtime/engine/TestConformance.ts";
import { NodeArchitecture } from "@alloco/runtime/host/Architecture.ts";
import * as BunServices from "@effect/platform-bun/BunServices";
import { layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import { ALPINE, CTR, optionsFor, sh } from "./EngineLab.ts";

/** Alpine with `git` among its packages. */
const GIT = "docker.io/alpine/git:v2.49.1";
const OPTIONS = optionsFor(`conformance-${Crypto.randomHex(3)}`);
const PREFIX = OPTIONS.installation;
const { CONTROL_FILE } = TestConformance;

/** The program never reads half a line: it is written aside, then renamed. */
const TELL = `printf "%s\\n" "$1" > ${CONTROL_FILE}.w && mv ${CONTROL_FILE}.w ${CONTROL_FILE} && while [ -e ${CONTROL_FILE} ]; do sleep 0.02; done`;

const tell = (id: ContainerId, line: string, isLast = false) =>
  Effect.asVoid(
    sh(
      `${CTR} tasks exec --exec-id tell-${Crypto.randomHex(4)} ${id} sh -c '${TELL}' sh '${line}'${isLast ? " || true" : ""}`,
    ),
  );

const ANYONE = { r: true, w: true, x: true } as const;

const makeSubject = Effect.gen(function* () {
  const engine = yield* Engine;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const onHost = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
  const says = (id: ContainerId, line: string, isLast = false) => onHost(tell(id, line, isLast));
  const architecture = yield* NodeArchitecture;
  const registry = yield* TestRegistry.make;
  const { id: alpine } = yield* engine.inspectImage(ALPINE);
  return {
    target: "containerd",
    capabilities: new Set(["evidence", "restartingState"] as const),
    image: ALPINE,
    otherImage: GIT,
    prefix: PREFIX,
    processes: {
      ready: (id) => says(id, "ready"),
      exit: (id, code) => says(id, `exit ${code}`, true),
      ignoreTerm: (id) => says(id, "ignore"),
      print: (id, stream, text) => says(id, `${stream} ${text}`),
      exhaustMemory: (id) => says(id, "hog", true),
    },
    observe: {
      storedLog: (id) =>
        Effect.map(
          onHost(sh(`cat ${OPTIONS.engineDir}/logs/${id}/*.log 2>/dev/null || true`)),
          (text) => (text === "" ? null : text),
        ),
      hostFile: Effect.fnUntraced(function* (path) {
        if (!(yield* fs.exists(path))) return null;
        const { uid, gid } = yield* fs.stat(path);
        return {
          uid: Option.getOrElse(uid, () => -1),
          gid: Option.getOrElse(gid, () => -1),
          text: yield* fs.readFileString(path),
        };
      }, Effect.orDie),
    },
    fixtures: {
      registry: Effect.succeed({
        host: registry.host,
        requests: Effect.sync(() => registry.requests.length),
      }),
      imageWith: Effect.fnUntraced(function* ({ volumes = [], stopSignal }) {
        const { layers, diffIds } = yield* TestRegistry.storedImage(alpine, architecture).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        const { ref } = yield* registry.publish("anonymous", `made-${Crypto.randomHex(3)}`, {
          layers,
          diffIds,
          config: {
            Volumes: Object.fromEntries(Arr.map(volumes, (path) => [path, {}])),
            ...(stopSignal === undefined ? {} : { StopSignal: stopSignal }),
          },
        });
        yield* engine.pullImage(ref);
        return ref;
      }, Effect.orDie),
      foreignContainer: (name, labels) => {
        const flags = Arr.map(
          Object.entries(labels),
          ([key, value]) => `--label '${key}=${value}'`,
        ).join(" ");
        return Effect.as(
          onHost(sh(`${CTR} run --detach ${flags} ${ALPINE} ${name} sleep infinity`)),
          ContainerId.make(name),
        );
      },
      hostDir: Effect.acquireRelease(
        Effect.tap(fs.makeTempDirectory({ directory: "/srv/alloco/lab", prefix: "dir-" }), (dir) =>
          fs.chmod(dir, FileMode.dirOf({ owner: ANYONE, group: ANYONE, other: ANYONE })),
        ),
        (dir) => Effect.ignore(fs.remove(dir, { recursive: true })),
      ).pipe(Effect.orDie),
    },
  } satisfies TestConformance.Subject;
});

const cleanUp = Effect.gen(function* () {
  const engine = yield* Engine;
  const containers = yield* engine.listContainers();
  yield* Effect.forEach(
    containers,
    ({ id }) => Effect.ignore(engine.removeContainer(id, { force: true })),
    { concurrency: 8, discard: true },
  );
  const volumes = yield* engine.listVolumes();
  yield* Effect.forEach(volumes, ({ name }) => Effect.ignore(engine.removeVolume(name)), {
    concurrency: 8,
    discard: true,
  });
  yield* sh(
    `for c in $(${CTR} containers ls -q | grep '^${PREFIX}-'); do ${CTR} tasks rm --force $c; ${CTR} containers rm $c; done`,
  );
}).pipe(Effect.orDie);

const required = Arr.filter(TestConformance.cases, (each) =>
  TestConformance.requiredOn(each, { target: "containerd" }),
);

const Live = EngineLive.layer(OPTIONS).pipe(
  Layer.provideMerge(Logger.silent),
  Layer.provideMerge(BunServices.layer),
);

layer(Live, { excludeTestServices: true, timeout: "3 minutes" })(
  "engine conformance: containerd",
  (it) => {
    it.effect("has the images its cases run", () =>
      Effect.gen(function* () {
        const engine = yield* Engine;
        yield* engine.pullImage(ALPINE);
        yield* engine.pullImage(GIT);
      }),
    );

    it.effect.each(required)("$name", (each) =>
      Effect.gen(function* () {
        const subject = yield* makeSubject;
        yield* TestConformance.qualify(each, subject).pipe(Effect.ensuring(cleanUp));
      }),
    );
  },
);
