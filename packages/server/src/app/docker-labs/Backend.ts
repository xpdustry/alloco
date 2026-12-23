/**
 * The one place a lab learns how to reach, break and inspect the real engine under test: the
 * engine layer it talks to, the processes it drives inside containers, what it reads around the
 * engine and what it does behind its back. Labs ask the backend; they do not reach for Docker.
 * `ALLOCO_LAB_BACKEND` picks one per invocation; Docker is the only one so far.
 */
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

import * as Engine from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import type { ContainerId } from "#engine/Objects.ts";
import * as TestConformance from "#engine/TestConformance.ts";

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

const observe: TestConformance.Observers = {
  reportedOom: Effect.fn("Backend.reportedOom")(function* (id: ContainerId) {
    // Docker can omit the oom event or publish it after die. Compare the live
    // stream through die with Docker's history for this exact container.
    // A relative --until rounds down to whole seconds and drops the latest events.
    const until = ((yield* Clock.currentTimeMillis) + 1) / 1000;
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
  }, Effect.orDie),
};

const faults: TestConformance.Faults = {
  restart: (id) => Lab.docker(["restart", "--time", "1", id]).pipe(Effect.asVoid, Effect.orDie),
};

const ids = (args: ReadonlyArray<string>) =>
  Effect.map(Lab.docker(args), (listed) => Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty));

const docker: Shape = {
  target: "docker",
  engine: (installation) =>
    Layer.unwrap(
      Effect.map(Lab.settings, ({ socket }) => Engine.layer({ installation, socketPath: socket })),
    ).pipe(Layer.orDie),
  subject: (prefix) =>
    Effect.map(Effect.orDie(Lab.imageId("alpine:3.21")), (image) => ({
      target: "docker",
      capabilities: new Set(["evidence", "replay", "restartingState"]),
      image,
      prefix,
      processes,
      observe,
      faults,
    })),
  cleanUp: Effect.fn("Backend.cleanUp")(function* (installation: string, prefix: string) {
    const containers = yield* ids([
      "ps",
      "--all",
      "--quiet",
      "--filter",
      `label=${Label.installation}=${installation}`,
    ]);
    if (containers.length > 0) yield* Lab.docker(["rm", "--force", "--volumes", ...containers]);
    const volumes = yield* ids(["volume", "ls", "--quiet", "--filter", `name=${prefix}`]);
    if (volumes.length > 0) yield* Lab.docker(["volume", "rm", "--force", ...volumes]);
  }, Effect.orDie),
};

const BACKENDS: Readonly<Record<string, Shape>> = { docker };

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
  return found;
}).pipe(Effect.orDie);

export const layer = Layer.effect(Backend, make);
