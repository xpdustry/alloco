/**
 * The conformance cases over Docker: the half of `engine/TestConformance.ts` that
 * `pnpm test:docker` runs, the same cases `engine/Conformance.test.ts` runs over `FakeEngine`.
 * Each case's containers run `PROGRAM` from Alpine and are told what to do over `docker exec`.
 * Everything a case made is removed after it, pass or fail, and before it, should a killed run
 * have left any.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

import * as Engine from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import type { ContainerId } from "#engine/Objects.ts";
import * as TestConformance from "#engine/TestConformance.ts";

import * as Lab from "./Lab.ts";

const INSTALLATION = "conformance";
const PREFIX = "alloco-conformance";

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
  reportedOom: Effect.fn("Conformance.reportedOom")(function* (id: ContainerId) {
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
  restart: (id) => Lab.docker(["restart", "--time", "1", id]).pipe(Effect.asVoid, Effect.orDie),
};

const ids = (args: ReadonlyArray<string>) =>
  Effect.map(Lab.docker(args), (listed) => Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty));

/** Every container and volume of the installation, and every volume Docker made under the prefix. */
const cleanUp = Effect.gen(function* () {
  const containers = yield* ids([
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${Label.installation}=${INSTALLATION}`,
  ]);
  if (containers.length > 0) yield* Lab.docker(["rm", "--force", "--volumes", ...containers]);
  const volumes = yield* ids(["volume", "ls", "--quiet", "--filter", `name=${PREFIX}`]);
  if (volumes.length > 0) yield* Lab.docker(["volume", "rm", "--force", ...volumes]);
}).pipe(Effect.orDie);

const engine = Layer.unwrap(
  Effect.map(Lab.settings, ({ socket }) =>
    Engine.layer({ installation: INSTALLATION, socketPath: socket }),
  ),
);

layer(Layer.merge(engine, NodeFileSystem.layer), { excludeTestServices: true })(
  "engine conformance: Docker",
  (it) => {
    it.effect.each(TestConformance.cases)("$name", (each) =>
      Effect.gen(function* () {
        yield* cleanUp;
        const image = yield* Lab.imageId("alpine:3.21");
        yield* each.run({ image, prefix: PREFIX, processes });
      }).pipe(Effect.ensuring(cleanUp)),
    );
  },
);
