/**
 * The conformance cases over `FakeEngine`: the half of `TestConformance.ts` that `pnpm check`
 * runs. Its other half runs the same cases over Docker (`app/docker-labs/Conformance.docker.test.ts`).
 */
import { layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import * as FakeEngine from "./FakeEngine.ts";
import * as TestConformance from "./TestConformance.ts";

const IMAGE = "alpine:3.21";
const OTHER_IMAGE = "alpine/git:latest";
const REGISTRY = "registry.invalid";
/** What the fake answers for what only a real runtime's host holds: no case it runs asks. */
const NO_HOST = "the fake has no host";
const encoder = new TextEncoder();

/** What the processes do, through the fake's control: it runs no program. */
const subject = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(IMAGE);
  yield* control.addImage(OTHER_IMAGE);
  return {
    target: "fake",
    capabilities: new Set(["evidence", "replay", "restartingState"]),
    image: IMAGE,
    otherImage: OTHER_IMAGE,
    prefix: "conformance",
    processes: {
      ready: () => Effect.void,
      exit: (id, exitCode) => control.exit(id, { exitCode }),
      ignoreTerm: control.ignoreStopSignal,
      print: (id, stream, text) =>
        control.writeOutput(id, { stream, chunk: encoder.encode(`${text}\n`) }),
      exhaustMemory: (id) => control.exit(id, { exitCode: 137, oomKilled: true }),
    },
    observe: {
      reportedOom: () => Effect.succeed({ oomKilled: true, actions: ["oom", "die"] }),
      storedLog: () => Effect.die(NO_HOST),
      hostFile: () => Effect.die(NO_HOST),
    },
    faults: { restart: control.restart },
    fixtures: {
      registry: Effect.succeed({
        host: REGISTRY,
        requests: Effect.map(control.registryAuths, (asked) => asked.length),
      }),
      imageWith: Effect.fnUntraced(function* (config) {
        const ref = `${REGISTRY}/fixture:latest`;
        yield* control.addImage(ref, { volumes: config.volumes ?? [] });
        return ref;
      }),
      foreignContainer: (name, labels) => control.plantForeignContainer(name, labels),
      hostDir: Effect.die(NO_HOST),
    },
  } satisfies TestConformance.Subject;
});

// A case the fake need not pass is not registered: nothing here may pass by skipping.
const required = Arr.filter(TestConformance.cases, (each) =>
  TestConformance.requiredOn(each, { target: "fake" }),
);

layer(FakeEngine.layer(), { buildPerTest: true })("engine conformance: FakeEngine", (it) => {
  it.effect.each(required)("$name", (each) =>
    Effect.flatMap(subject, (made) => TestConformance.qualify(each, made)),
  );
});
