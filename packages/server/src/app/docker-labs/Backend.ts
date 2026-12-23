/**
 * The one place a lab learns how to reach, break and inspect the real engine under test: the
 * engine layer it talks to, the processes it drives inside containers, what it reads around the
 * engine and what it does behind its back. Labs ask the backend; they do not reach for Docker.
 * `ALLOCO_LAB_BACKEND` picks one per invocation; Docker is the only one so far.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a stub registry the engine reaches on loopback, outside the node's own clients.
import * as NodeHttp from "node:http";

import { FileMode } from "@alloco/contract";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as Engine from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import type { Labels } from "#engine/Labels.ts";
import { ContainerId } from "#engine/Objects.ts";
import * as TestConformance from "#engine/TestConformance.ts";

import { ALPINE } from "./CheckoutImages.ts";
import * as Lab from "./Lab.ts";

interface Shape {
  readonly target: TestConformance.Target;
  /** The engine under test, its objects owned by `installation`. */
  readonly engine: (installation: string) => Layer.Layer<Engine.Engine>;
  /** What the conformance cases drive, read and break; their objects named under `prefix`. */
  readonly subject: (prefix: string) => Effect.Effect<TestConformance.Subject>;
  /** Removes every object `installation` owns, and every volume named under `prefix`. */
  readonly cleanUp: (installation: string, prefix: string) => Effect.Effect<void>;
}

export class Backend extends Context.Service<Backend, Shape>()("alloco/app/Backend") {}

/**
 * Hands `PROGRAM` its next line and returns once it took it: written aside and renamed, so the
 * program never reads half a line.
 */
const TELL = `printf '%s\\n' "$1" > ${TestConformance.CONTROL_FILE}.w && mv ${TestConformance.CONTROL_FILE}.w ${TestConformance.CONTROL_FILE} && while [ -e ${TestConformance.CONTROL_FILE} ]; do sleep 0.02; done`;

/** `line` told; an exit or an OOM kill may end the `docker exec` with the process it runs in. */
const tell = (id: ContainerId, line: string, ending = false) => {
  const args = ["exec", id, "sh", "-c", TELL, "sh", line];
  return ending
    ? Lab.dockerRun(args).pipe(Effect.asVoid, Effect.orDie)
    : Lab.docker(args).pipe(Effect.asVoid, Effect.orDie);
};

const processes: TestConformance.Processes = {
  ready: (id) => tell(id, "ready"),
  exit: (id, code) => tell(id, `exit ${code}`, true),
  ignoreTerm: (id) => tell(id, "ignore"),
  print: (id, stream, text) => tell(id, `${stream} ${text}`),
  exhaustMemory: (id) => tell(id, "hog", true),
};

const reportedOom: TestConformance.Observers["reportedOom"] = Effect.fn("Backend.reportedOom")(
  function* (id: ContainerId) {
    // Docker can omit the oom event or publish it after die. Compare the live
    // stream through die with Docker's history for this exact container.
    // A relative --until rounds down to whole seconds and drops the latest events.
    const now = yield* Clock.currentTimeMillis;
    const until = (now + 1) / 1000;
    const history = yield* Lab.docker([
      "events",
      "--since",
      "1m",
      "--until",
      String(until),
      "--filter",
      `container=${id}`,
      "--filter",
      "event=oom",
      "--filter",
      "event=die",
      "--format",
      "{{.Action}}",
    ]);
    const actions = Str.split(history, "\n");
    const die = actions.indexOf("die");
    assert.isAtLeast(die, 0, history);
    const flag = yield* Lab.docker(["inspect", "--format", "{{.State.OOMKilled}}", id]);
    assert.oneOf(flag, ["true", "false"]);
    return { oomKilled: flag === "true", actions: actions.slice(0, die + 1) };
  },
  Effect.orDie,
);

/** Where Docker keeps `id`'s output (`json-file`), read back; `null` under the `none` driver. */
const storedLog = Effect.fn("Backend.storedLog")(function* (id: ContainerId) {
  const path = yield* Lab.docker(["inspect", "--format", "{{.LogPath}}", id]);
  if (path === "") return null;
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(path);
}, Effect.orDie);

const hostFile = Effect.fn("Backend.hostFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(path);
  if (!exists) return null;
  const info = yield* fs.stat(path);
  const text = yield* fs.readFileString(path);
  return {
    uid: Option.getOrElse(info.uid, () => -1),
    gid: Option.getOrElse(info.gid, () => -1),
    text,
  };
}, Effect.orDie);

/** A registry on loopback that answers every request 404 and counts them. */
const registry = Effect.gen(function* () {
  let requests = 0;
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const made = NodeHttp.createServer((_, response) => {
        requests += 1;
        response.writeHead(404).end();
      });
      made.listen(0, "127.0.0.1", () => resume(Effect.succeed(made)));
    }),
    (made) =>
      Effect.callback<void>((resume) => {
        made.closeAllConnections();
        made.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  // Docker reaches a registry on 127.0.0.0/8 over plain HTTP.
  return { host: `127.0.0.1:${port}`, requests: Effect.sync(() => requests) };
});

const imageWith = Effect.fn("Backend.imageWith")(function* (config: {
  readonly volumes?: ReadonlyArray<string>;
  readonly stopSignal?: string;
}) {
  const lines = [
    `FROM ${ALPINE}`,
    // Its own image, never Alpine's under another name: a removal must not reach Alpine.
    "LABEL alloco.conformance=fixture",
    ...Arr.map(config.volumes ?? [], (path) => `VOLUME ${path}`),
    ...(config.stopSignal === undefined ? [] : [`STOPSIGNAL ${config.stopSignal}`]),
  ];
  return yield* Lab.build("alloco-lab/conformance", `${Arr.join(lines, "\n")}\n`);
}, Effect.orDie);

const foreignContainer = Effect.fn("Backend.foreignContainer")(function* (
  name: string,
  labels: Labels,
) {
  const image = yield* Lab.imageId(ALPINE);
  const flags = Arr.flatMap(Object.entries(labels), ([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
  const id = yield* Lab.docker([
    "run",
    "--detach",
    "--name",
    name,
    ...flags,
    image,
    "sleep",
    "infinity",
  ]);
  return ContainerId.make(id);
}, Effect.orDie);

const ANYONE = { r: true, w: true, x: true } as const;

const hostDir = Effect.gen(function* () {
  const dir = yield* Lab.scratch("conformance-");
  const fs = yield* FileSystem.FileSystem;
  // The mkdtemp default 0700 keeps uid 1000 out; anyone may write here.
  yield* fs.chmod(dir, FileMode.dirOf({ owner: ANYONE, group: ANYONE, other: ANYONE }));
  return dir;
}).pipe(Effect.orDie);

const faults: TestConformance.Faults = {
  restart: (id) => Lab.docker(["restart", "--time", "1", id]).pipe(Effect.asVoid, Effect.orDie),
};

const ids = (args: ReadonlyArray<string>) =>
  Effect.map(Lab.docker(args), (listed) => Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty));

const docker = Effect.gen(function* () {
  // What reads the host does so through this process's own file system.
  const fs = yield* FileSystem.FileSystem;
  const onHost = Effect.provideService(FileSystem.FileSystem, fs);
  const observe: TestConformance.Observers = {
    reportedOom,
    storedLog: (id) => onHost(storedLog(id)),
    hostFile: (path) => onHost(hostFile(path)),
  };
  const fixtures: TestConformance.Fixtures = {
    registry,
    imageWith,
    foreignContainer,
    hostDir: onHost(hostDir),
  };
  return {
    target: "docker",
    engine: (installation) =>
      Layer.unwrap(
        Effect.map(Lab.settings, ({ socket }) =>
          Engine.layer({ installation, socketPath: socket }),
        ),
      ).pipe(Layer.orDie),
    subject: Effect.fn("Backend.subject")(function* (prefix: string) {
      const image = yield* Lab.imageId(ALPINE);
      // Already built for every lab run: Alpine with `git` among its packages.
      const otherImage = yield* Lab.toolsImage;
      return {
        target: "docker" as const,
        capabilities: new Set<TestConformance.Need>(["evidence", "replay", "restartingState"]),
        image,
        otherImage,
        prefix,
        processes,
        observe,
        faults,
        fixtures,
      };
    }, Effect.orDie),
    cleanUp: Effect.fn("Backend.cleanUp")(function* (installation: string, prefix: string) {
      const containers = yield* ids([
        "ps",
        "--all",
        "--quiet",
        "--filter",
        `label=${Label.installation}=${installation}`,
      ]);
      // A planted container may carry another installation's label, but never another name.
      const named = yield* ids(["ps", "--all", "--quiet", "--filter", `name=^/?${prefix}-`]);
      const all = Arr.dedupe([...containers, ...named]);
      if (all.length > 0) yield* Lab.docker(["rm", "--force", "--volumes", ...all]);
      const volumes = yield* ids(["volume", "ls", "--quiet", "--filter", `name=^${prefix}`]);
      if (volumes.length > 0) yield* Lab.docker(["volume", "rm", "--force", ...volumes]);
    }, Effect.orDie),
  } satisfies Shape;
});

const BACKENDS: Readonly<Record<string, Effect.Effect<Shape, never, FileSystem.FileSystem>>> = {
  docker,
};

/**
 * The target `ALLOCO_LAB_BACKEND` names, read once for registering cases; `undefined` for a name
 * no backend has, whose layer then fails every case.
 */
export const selectedTarget = (): TestConformance.Target | undefined => {
  // oxlint-disable-next-line effecttsgo/process-env -- Vitest registers cases before any layer runs.
  const name = process.env["ALLOCO_LAB_BACKEND"] ?? "docker";
  return name === "docker" ? "docker" : undefined;
};

const make = Effect.gen(function* () {
  const name = yield* Config.String("ALLOCO_LAB_BACKEND").pipe(Config.withDefault("docker"));
  const found = BACKENDS[name];
  // An unknown backend is a failed qualification, not an empty pass.
  if (found === undefined) return yield* Effect.die(`no lab backend named ${name}`);
  return yield* found;
}).pipe(Effect.orDie);

export const layer = Layer.effect(Backend, make);
