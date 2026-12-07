import { Ids, System } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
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
  scratchVolume: "scratch",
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

/**
 * The archive a reader that writes `chunks` and exits `exitCode` streams, run to its end: the
 * bytes, or why it was refused.
 */
const read = Effect.fn("read")(function* (
  chunks: ReadonlyArray<string>,
  exitCode: number,
  imageBytes: number,
) {
  const engine = yield* Engine;
  const container = ContainerId.make("reader");
  const reading = {
    ...engine,
    listContainers: () => Effect.succeed([]),
    createContainer: () => Effect.succeed(container),
    removeContainer: () => Effect.void,
    startContainer: () => Effect.void,
    waitContainer: () => Effect.succeed({ exitCode }),
    attach: () =>
      Effect.succeed({
        output: Stream.fromIterable([
          ...chunks.map((text) => ({ stream: "stdout" as const, chunk: encoder.encode(text) })),
          { stream: "stderr" as const, chunk: encoder.encode("cat: short read\n") },
        ]),
        write: () => Effect.void,
      }),
  };
  const job = yield* jobOf;
  return yield* Effect.scoped(
    Effect.flatMap(
      BuildKit.archiveOf(reading, BuildKit.readerSpec("ins1", "alloco", job), imageBytes),
      (archive) => archive.pipe(Stream.decodeText, Stream.runCollect),
    ),
  ).pipe(
    Effect.map((texts) => texts.join("")),
    Effect.catchTags({ BuildImageInvalid: (refused) => Effect.succeed(refused.detail) }),
  );
});

const BUILD = Ids.BuildId.make("bld_01m83gn9e8ef7bz15dxksj99sv");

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
      assert.deepInclude(body.HostConfig.Mounts[0], { Source: "scratch", Target: "/work" });
      assert.deepStrictEqual(
        Hardening.uncoveredVolumes(spec.success, ["/home/user/.local/share/buildkit"]),
        [],
      );
      assert.include(body.Env, "BUILDKITD_FLAGS=--root /work/buildkit");
      assert.include(body.Env, `ALLOCO_TAG=alloco.local/build:${job.buildId}`);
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

  it("reads the image back offline, unprivileged and unlogged, the scratch alone read-only", () => {
    const spec = BuildKit.readerSpec("ins1", "sha256:alloco", {
      buildId: BUILD,
      scratchVolume: "s",
    });
    const body = Hardening.createBody(spec, { installation: "ins1", lsm: "apparmor" });
    assert.deepStrictEqual(body.Entrypoint, ["/bin/cat", "--", "/work/image.tar"]);
    assert.deepStrictEqual(body.HostConfig.CapAdd, []);
    assert.include(body.HostConfig.SecurityOpt, "no-new-privileges=true");
    assert.strictEqual(body.HostConfig.NetworkMode, "none");
    assert.deepStrictEqual(body.HostConfig.Mounts, [
      {
        Type: "volume",
        Source: "s",
        Target: "/work",
        ReadOnly: true,
        VolumeOptions: { NoCopy: true },
      },
    ]);
    assert.deepStrictEqual(body.HostConfig.LogConfig, { Type: "none" });
    assert.strictEqual(body.Labels["alloco.build"], BUILD);
  });

  it.effect("streams exactly the bytes the build reported, from a reader that exits 0", () =>
    Effect.gen(function* () {
      const exact = yield* read(["ab", "cd"], 0, 4);
      const longer = yield* read(["ab", "cde"], 0, 4);
      const shorter = yield* read(["ab"], 0, 4);
      const failed = yield* read(["ab", "cd"], 1, 4);
      assert.strictEqual(exact, "abcd");
      assert.strictEqual(longer, "it holds more than the 4 bytes the build reported");
      assert.strictEqual(shorter, "it holds 2 bytes, not the 4 the build reported");
      assert.strictEqual(failed, "reading it exited 1: cat: short read");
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
