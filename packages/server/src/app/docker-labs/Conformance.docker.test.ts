/**
 * The conformance cases over the lab's backend (`Backend.ts`, Docker today): the half of
 * `engine/TestConformance.ts` that `pnpm test:docker` runs, the same cases
 * `engine/Conformance.test.ts` runs over `FakeEngine`. Each case's containers run `PROGRAM` from
 * Alpine and are told what to do through the backend. Everything a case made is removed after
 * it, pass or fail, and before it, should a killed run have left any.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TestConformance from "#engine/TestConformance.ts";

import * as Backend from "./Backend.ts";

const INSTALLATION = "conformance";
const PREFIX = "alloco-conformance";

const engine = Layer.unwrap(Effect.map(Backend.Backend, (backend) => backend.engine(INSTALLATION)));

// A case the backend need not pass is not registered: nothing here may pass by skipping. An
// unknown backend registers every case, and each fails as its layer refuses the name.
const target = Backend.selectedTarget();
const required = Arr.filter(
  TestConformance.cases,
  (each) => target === undefined || TestConformance.requiredOn(each, { target }),
);

layer(Layer.provideMerge(engine, Backend.layer).pipe(Layer.provide(NodeFileSystem.layer)), {
  excludeTestServices: true,
})("engine conformance: Docker", (it) => {
  it.effect.each(required)("$name", (each) =>
    Effect.gen(function* () {
      const backend = yield* Backend.Backend;
      const cleanUp = backend.cleanUp(INSTALLATION, PREFIX);
      yield* cleanUp;
      const subject = yield* backend.subject(PREFIX);
      yield* TestConformance.qualify(each, subject).pipe(Effect.ensuring(cleanUp));
    }),
  );
});
