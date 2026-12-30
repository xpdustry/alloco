import { Ids, System } from "@alloco/contract";
import * as Lines from "@alloco/runtime/console/ConsoleLines.ts";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import type * as StepDefinitions from "#ops/StepDefinitions.ts";

import * as BuildKit from "./BuildKit.ts";

const encoder = new TextEncoder();

const jobOf = Effect.map(Ids.make("bld"), (buildId): BuildKit.BuildJob => ({
  buildId,
  scratch: "/srv/alloco/volumes/.builds/scratch/bld",
  cache: "/srv/alloco/volumes/.builds/cache/prj",
  pipe: "/run/alloco/builds/bld",
  network: "builds",
  context: ".",
  dockerfile: "Dockerfile",
  dockerfileContent: null,
  limits: System.DEFAULT_BUILD_SETTINGS,
  args: [],
  registries: {},
}));

/** The lines a build hands on when its live log stalls after `live` and its whole log ends in `harvested`. */
const delivered = Effect.fn("delivered")(function* (
  live: string | ReadonlyArray<string>,
  harvested: string,
  args: BuildKit.BuildJob["args"] = [],
) {
  const engine = yield* Engine;
  const caughtUp = yield* Deferred.make<void>();
  const container = ContainerId.make("fixture");
  const job = { ...(yield* jobOf), args };
  const mask = Masking.make(Policy.secretsOf(BuildKit.buildRequest(job, "builder")));
  const masker = mask.masker();
  const chunks = typeof live === "string" ? [live] : live;
  const lastLive = mask.text(Arr.join(chunks, "")).trimEnd().split("\n").at(-1) ?? "";
  const following = {
    ...engine,
    listContainers: () =>
      Effect.succeed([
        {
          id: container,
          name: "buildkit",
          image: "builder",
          state: "running" as const,
          labels: {},
        },
      ]),
    logs: () =>
      Stream.concat(
        Stream.fromIterable(
          Arr.map(chunks, (chunk) => ({
            stream: "stdout" as const,
            chunk: masker.push(encoder.encode(chunk)),
          })),
        ),
        Stream.never,
      ),
  };
  const operationId = yield* Ids.make("op");
  const unused = Effect.die("not used by the build step");
  const context: StepDefinitions.StepContext = {
    operationId,
    stepIdx: 2,
    attempt: 1,
    holdUnit: () => unused,
    recordWriterStates: () => unused,
    commitStepData: () => unused,
    createWorker: () => unused,
    discardWorker: unused,
    note: () => unused,
    runWorker: () =>
      Effect.as(Deferred.await(caughtUp), {
        containerId: container,
        exitCode: 0,
        logs: mask.text(harvested),
      }),
  };
  const lines: Array<string> = [];
  yield* BuildKit.runOn(following, "builder")(context, job, (batch) =>
    Effect.andThen(
      Effect.sync(() => lines.push(...batch)),
      Arr.some(batch, (line) => line === lastLive)
        ? Deferred.succeed(caughtUp, undefined)
        : Effect.void,
    ),
  );
  return lines;
});

layer(FakeEngine.layer(), { buildPerTest: true })("builds/BuildKit", (it) => {
  it.effect("hands on what the follow missed, once", () =>
    Effect.gen(function* () {
      const repeats = yield* delivered("first\nrepeat\n", "first\nrepeat\nmiddle\nrepeat\nlast\n");
      assert.deepStrictEqual(repeats, ["first", "repeat", "middle", "repeat", "last"]);
      const cut = yield* delivered("alpha\nbeta\ngamma\n", "mma\nbeta\ndelta\n");
      assert.deepStrictEqual(cut, ["alpha", "beta", "gamma", "beta", "delta"]);
    }),
  );

  it.effect("masks a secret by line, across a line cut and across chunks, live and harvested", () =>
    Effect.gen(function* () {
      const version = yield* Ids.make("scv");
      const secret = "S3CR3T-VALUE";
      const pem = "-----BEGIN KEY-----\nAAAAsecretline1\nBBBBsecretline2\n-----END KEY-----";
      const args = [
        { name: "TOKEN", secret: Redacted.make(secret), version },
        { name: "KEY", secret: Redacted.make(pem), version },
      ];
      // The 8,192-character line cut falls inside the secret, and so does a chunk boundary.
      const long = `${"x".repeat(Lines.MAX_LINE_CHARS - 4)}${secret}y\n`;
      const live = [
        long.slice(0, Lines.MAX_LINE_CHARS - 1),
        long.slice(Lines.MAX_LINE_CHARS - 1),
        "#9 AAAAsecretline1\n",
      ];
      const rest = `#10 ${secret}\n#11 BBBBsecretline2\n`;
      const lines = yield* delivered(live, `${Arr.join(live, "")}${rest}`, args);
      const all = Arr.join(lines, "\n");
      for (const part of ["S3C", "CR3", "VALUE", "LUE", "secretline"]) assert.notInclude(all, part);
      assert.deepStrictEqual(lines.slice(-3), [
        "#9 [alloco_secret]",
        "#10 [alloco_secret]",
        "#11 [alloco_secret]",
      ]);
    }),
  );
});
