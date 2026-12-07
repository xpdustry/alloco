import { Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { Engine } from "#engine/Engine.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import * as Hardening from "#engine/Hardening.ts";
import { ContainerId } from "#engine/Objects.ts";
import type * as Steps from "#ops/Steps.ts";
import { buildWorkerCreateSpec } from "#worker/Specs.ts";

import * as BuildKit from "./BuildKit.ts";

const encoder = new TextEncoder();

const jobOf = Effect.map(Ids.make("bld"), (buildId): BuildKit.BuildJob => ({
  buildId,
  scratch: "/srv/alloco/volumes/.builds/scratch/bld",
  cache: "/srv/alloco/volumes/.builds/cache/prj",
  network: "builds",
  context: ".",
  dockerfile: "Dockerfile",
  limits: System.DEFAULT_BUILD_SETTINGS,
}));

/**
 * A build step whose live follow delivers `live` and then stalls, and whose worker, once the follow
 * delivered `live`'s last line, exits with `harvested` as the tail of its log: every line the
 * step hands on, in order.
 */
const delivered = Effect.fn("delivered")(function* (live: string, harvested: string) {
  const engine = yield* Engine;
  const caughtUp = yield* Deferred.make<void>();
  const container = ContainerId.make("fixture");
  const lastLive = live.trimEnd().split("\n").at(-1) ?? "";
  const following = {
    ...engine,
    listContainers: () =>
      Effect.succeed([
        { id: container, name: "buildkit", image: "builder", state: "running", labels: {} },
      ]),
    logs: () =>
      Stream.concat(
        Stream.make({ stream: "stdout" as const, chunk: encoder.encode(live) }),
        Stream.never,
      ),
  };
  const operationId = yield* Ids.make("op");
  const unused = Effect.die("not used by the build step");
  const context: Steps.StepContext = {
    operationId,
    stepIdx: 2,
    attempt: 1,
    input: null,
    recordWriterStates: () => unused,
    commitStepData: () => unused,
    runWorker: () =>
      Effect.as(Deferred.await(caughtUp), { containerId: container, exitCode: 0, logs: harvested }),
  };
  const job = yield* jobOf;
  const lines: Array<string> = [];
  yield* BuildKit.runOn(following, "builder")(context, job, (batch) =>
    Effect.andThen(
      Effect.sync(() => lines.push(...batch)),
      batch.includes(lastLive) ? Deferred.succeed(caughtUp, undefined) : Effect.void,
    ),
  );
  return lines;
});

layer(FakeEngine.layer(), { buildPerTest: true })("builds/BuildKit", (it) => {
  it.effect("runs rootless BuildKit nested, with no capability beyond its ID maps'", () =>
    Effect.gen(function* () {
      const job = yield* jobOf;
      const operationId = yield* Ids.make("op");
      const spec = buildWorkerCreateSpec(
        { ...BuildKit.buildRequest(job, "moby/buildkit:rootless"), operationId, stepIdx: 2 },
        "ins1",
      );
      if (Result.isFailure(spec)) return assert.fail(spec.failure.message);
      const body = Hardening.createBody(spec.success, { installation: "ins1", lsm: "apparmor" });
      assert.strictEqual(body.User, "1000:1000");
      assert.strictEqual(body.HostConfig.Privileged, false);
      assert.deepStrictEqual(body.HostConfig.CapDrop, ["ALL"]);
      assert.deepStrictEqual(body.HostConfig.CapAdd, ["SETUID", "SETGID"]);
      assert.deepStrictEqual(body.HostConfig.SecurityOpt, [
        "seccomp=unconfined",
        "apparmor=unconfined",
      ]);
      assert.deepStrictEqual(body.HostConfig.MaskedPaths, []);
      assert.deepStrictEqual(body.HostConfig.ReadonlyPaths, []);
      assert.strictEqual(body.HostConfig.ReadonlyRootfs, true);
      assert.strictEqual(body.HostConfig.NetworkMode, "builds");
      assert.deepStrictEqual(
        Arr.map(body.HostConfig.Mounts, (mount) => [mount.Type, mount.Source, mount.Target]),
        [
          ["bind", "/srv/alloco/volumes/.builds/scratch/bld", "/work"],
          ["bind", "/srv/alloco/volumes/.builds/cache/prj", "/work/buildkit"],
        ],
        "the scratch, and the project's cache as BuildKit's state",
      );
      assert.deepStrictEqual(
        Hardening.uncoveredVolumes(spec.success, ["/home/user/.local/share/buildkit"]),
        [],
      );
      assert.include(body.Env, "BUILDKITD_FLAGS=--root /work/buildkit");
      assert.include(body.Env, `ALLOCO_TAG=alloco.local/build:${job.buildId}`);
      // A quarter of the default 20 GiB build disk, in BuildKit's MB.
      assert.include(body.Env, "ALLOCO_KEEP_MB=5368");
      assert.strictEqual(body.HostConfig.PidsLimit, 4096);
    }),
  );

  it.effect("nests namespaces in no other worker or container", () =>
    Effect.gen(function* () {
      const refused = buildWorkerCreateSpec(
        {
          operationId: yield* Ids.make("op"),
          stepIdx: 1,
          kind: "git-fetch",
          image: "alloco",
          command: [],
          user: BuildKit.BUILDER_USER,
          mounts: [{ type: "volume", name: "scratch", target: "/work" }],
          network: { mode: "bridge", network: "builds" },
          userNamespaces: true,
        },
        "ins1",
      );
      assert.isTrue(Result.isFailure(refused));
      assert.include(
        Hardening.nestingRefusal({ kind: "helper", userNamespaces: true }),
        "only a builder may",
      );
      assert.isUndefined(Hardening.nestingRefusal({ kind: "builder", userNamespaces: true }));
    }),
  );

  it.effect("hands on every line the follow missed, a repeat of its last one included", () =>
    Effect.gen(function* () {
      const lines = yield* delivered("first\nrepeat\n", "first\nrepeat\nmiddle\nrepeat\nlast\n");
      assert.deepStrictEqual(lines, ["first", "repeat", "middle", "repeat", "last"]);
    }),
  );

  it.effect("lines a tail cut mid-line up with what the follow delivered", () =>
    Effect.gen(function* () {
      const lines = yield* delivered("alpha\nbeta\ngamma\n", "mma\nbeta\ndelta\n");
      assert.deepStrictEqual(lines, ["alpha", "beta", "gamma", "beta", "delta"]);
    }),
  );
});
