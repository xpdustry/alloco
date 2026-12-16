/**
 * The conformance cases over `FakeEngine`: the half of `TestConformance.ts` that `pnpm check`
 * runs. Its other half runs the same cases over Docker (`app/docker-labs/Conformance.docker.test.ts`).
 */
import { layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as FakeEngine from "./FakeEngine.ts";
import * as TestConformance from "./TestConformance.ts";

const IMAGE = "alpine:3.21";
const encoder = new TextEncoder();

/** What the processes do, through the fake's control: it runs no program. */
const subject = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(IMAGE);
  return {
    image: IMAGE,
    prefix: "conformance",
    processes: {
      ready: () => Effect.void,
      exit: (id, exitCode) => control.exit(id, { exitCode }),
      ignoreTerm: control.ignoreStopSignal,
      print: (id, stream, text) =>
        control.writeOutput(id, { stream, chunk: encoder.encode(`${text}\n`) }),
      exhaustMemory: (id) => control.exit(id, { exitCode: 137, oomKilled: true }),
      reportedOom: () => Effect.succeed({ oomKilled: true, actions: ["oom", "die"] }),
      restart: control.restart,
    },
  } satisfies TestConformance.Subject;
});

layer(FakeEngine.layer(), { buildPerTest: true })("engine conformance: FakeEngine", (it) => {
  it.effect.each(TestConformance.cases)("$name", (each) => Effect.flatMap(subject, each.run));
});
