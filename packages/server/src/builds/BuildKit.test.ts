import { Ids, System } from "@alloco/contract";
import * as Lines from "@alloco/runtime/console/ConsoleLines.ts";
import * as Policy from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as Hardening from "@alloco/runtime/engine/Hardening.ts";
import * as Masking from "@alloco/runtime/engine/Masking.ts";
import { WorkerFailed } from "@alloco/runtime/worker/WorkerErrors.ts";
import { buildWorkerCreateSpec } from "@alloco/runtime/worker/WorkerSpecs.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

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
  limits: System.DEFAULT_BUILD_SETTINGS,
  args: [],
  registries: {},
}));

/**
 * A build step whose live follow delivers `live` and then stalls, and whose worker, once the follow
 * delivered `live`'s last line, exits `exitCode` with `harvested` as the tail of its log: every
 * line the step hands on, in order, and what it made of the build.
 */
const delivered = Effect.fn("delivered")(function* (
  live: string | ReadonlyArray<string>,
  harvested: string,
  exitCode = 0,
  with_: Partial<BuildKit.BuildJob> = {},
  result: Option.Option<string> = Option.none(),
) {
  const engine = yield* Engine;
  const caughtUp = yield* Deferred.make<void>();
  const container = ContainerId.make("fixture");
  const job = { ...(yield* jobOf), ...with_ };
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
    runWorker: () => {
      const logs = mask.text(harvested);
      return Effect.andThen(
        Deferred.await(caughtUp),
        exitCode === 0
          ? Effect.succeed({ containerId: container, exitCode, logs })
          : WorkerFailed.make({ exitCode, logs }),
      );
    },
  };
  const lines: Array<string> = [];
  const read = () => Effect.succeed(result);
  const outcome = yield* BuildKit.runOn(following, "builder", read)(context, job, (batch) =>
    Effect.andThen(
      Effect.sync(() => lines.push(...batch)),
      Arr.some(batch, (line) => line === lastLive)
        ? Deferred.succeed(caughtUp, undefined)
        : Effect.void,
    ),
  );
  return { lines, outcome };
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
      const resolved = Policy.resolve(spec.success, { installation: "ins1", lsm: "apparmor" });
      assert.deepInclude(resolved, {
        user: { uid: 1000, gid: 1000 },
        capabilities: ["SETUID", "SETGID"],
        seccomp: "unconfined",
        lsm: { module: "apparmor", profile: "unconfined" },
        systemPaths: "unmasked",
        network: { mode: "bridge", network: "builds" },
      });
      assert.isTrue(resolved.rootfs.readOnly);
      assert.deepStrictEqual(
        Arr.map(resolved.mounts, ({ kind, source, target, readOnly }) => [
          kind,
          source,
          target,
          readOnly,
        ]),
        [
          ["bind", "/srv/alloco/volumes/.builds/scratch/bld", "/work", false],
          ["bind", "/srv/alloco/volumes/.builds/cache/prj", "/work/buildkit", false],
          ["bind", "/run/alloco/builds/bld", "/out", true],
        ],
        "the scratch, the project's cache as BuildKit's state, and the image's FIFO",
      );
      const env = Policy.envLines(resolved.process);
      assert.include(env, "BUILDKITD_FLAGS=--root /work/buildkit");
      assert.include(env, `ALLOCO_TAG=alloco.local/build:${job.buildId}`);
      // A quarter of the default 20 GiB build disk, in BuildKit's MB.
      assert.include(env, "ALLOCO_KEEP_MB=5368");
      assert.strictEqual(resolved.limits.pids, 4096);
    }),
  );

  it.effect("passes plain arguments as build args, secret ones and registry logins as env", () =>
    Effect.gen(function* () {
      const version = yield* Ids.make("scv");
      const job: BuildKit.BuildJob = {
        ...(yield* jobOf),
        args: [
          { name: "VERSION", plain: "1.2 with spaces,commas=and equals" },
          { name: "NPM_TOKEN", secret: Redacted.make("npm-secret-value"), version },
        ],
        registries: {
          "docker.io": { username: "ada", password: Redacted.make("hub-pass") },
          "ghcr.io": { username: "bot", password: Redacted.make("ghcr-pass") },
        },
      };
      const request = BuildKit.buildRequest(job, "moby/buildkit:rootless");
      assert.deepStrictEqual(request.command.slice(2), [
        "--opt",
        "build-arg:VERSION=1.2 with spaces,commas=and equals",
        "--secret",
        "id=NPM_TOKEN,env=ALLOCO_SECRET_NPM_TOKEN",
      ]);
      const spec = buildWorkerCreateSpec(
        { ...request, operationId: yield* Ids.make("op"), stepIdx: 2 },
        "ins1",
      );
      if (Result.isFailure(spec)) return assert.fail(spec.failure.message);
      const resolved = Policy.resolve(spec.success, { installation: "ins1", lsm: "apparmor" });
      const env = Policy.envLines(resolved.process);
      assert.include(env, "ALLOCO_SECRET_NPM_TOKEN=npm-secret-value");
      const hub = btoa("ada:hub-pass");
      const ghcr = btoa("bot:ghcr-pass");
      assert.include(
        env,
        `ALLOCO_DOCKER_AUTH={"auths":{"ghcr.io":{"auth":"${ghcr}"},"https://index.docker.io/v1/":{"auth":"${hub}"}}}`,
      );
      // The container's labels hash secrets by version, never by value.
      assert.isFalse(Arr.some(Object.values(resolved.labels), Str.includes("npm-secret-value")));
      const redacted = Arr.map(Policy.secretsOf(request), Redacted.value);
      for (const value of ["npm-secret-value", "hub-pass", btoa("ada:hub-pass"), "ghcr-pass"]) {
        assert.include(redacted, value);
      }
      assert.notInclude(redacted, "1.2 with spaces,commas=and equals");
    }),
  );

  it.effect("masks secret values in the lines it follows and the tail it harvests", () =>
    Effect.gen(function* () {
      const version = yield* Ids.make("scv");
      const pem = "-----BEGIN KEY-----\nAAAAsecretline1\nBBBBsecretline2\n-----END KEY-----";
      const live = "#5 echo s3cr3t-value\n#5 AAAAsecretline1 seen\n#5 done\n";
      const { lines } = yield* delivered(live, `${live}#6 BBBBsecretline2 again\n`, 0, {
        args: [
          { name: "TOKEN", secret: Redacted.make("s3cr3t-value"), version },
          { name: "KEY", secret: Redacted.make(pem), version },
          { name: "PLAIN", plain: "visible" },
        ],
      });
      assert.deepStrictEqual(lines, [
        "#5 echo [alloco_secret]",
        "#5 [alloco_secret] seen",
        "#5 done",
        "#6 [alloco_secret] again",
      ]);
    }),
  );

  it.effect("masks a secret a line cut or a chunk boundary splits, live and harvested", () =>
    Effect.gen(function* () {
      const version = yield* Ids.make("scv");
      const secret = "S3CR3T-VALUE";
      const args = [{ name: "TOKEN", secret: Redacted.make(secret), version }];
      // The 8,192-character line cut falls inside the secret, and so does a chunk boundary.
      const long = `${"x".repeat(Lines.MAX_LINE_CHARS - 4)}${secret}y\n`;
      const live = [
        long.slice(0, Lines.MAX_LINE_CHARS - 1),
        long.slice(Lines.MAX_LINE_CHARS - 1),
        "#9 done\n",
      ];
      const { lines } = yield* delivered(live, `${long}#9 done\n#10 ${secret}\n`, 0, { args });
      const all = Arr.join(lines, "\n");
      for (const fragment of ["S3C", "CR3", "VALUE", "LUE"]) assert.notInclude(all, fragment);
      assert.include(all, "[alloco_secret]");
      assert.strictEqual(lines.at(-1), "#10 [alloco_secret]");
    }),
  );

  it.effect("reads the result apart from the log, whatever a secret masks in it", () =>
    Effect.gen(function* () {
      const version = yield* Ids.make("scv");
      const digest = `sha256:${"1".repeat(64)}`;
      const { lines, outcome } = yield* delivered(
        `#1 RUN 1\n`,
        `#1 RUN 1\n#2 exporting ${digest}\n`,
        0,
        { args: [{ name: "ONE", secret: Redacted.make(digest), version }] },
        Option.some(`{"containerimage.digest":"${digest}"}`),
      );
      assert.deepStrictEqual(outcome, { status: "ok", digest });
      assert.deepStrictEqual(lines, ["#1 RUN 1", "#2 exporting [alloco_secret]"]);
      const missing = yield* delivered("#1 done\n", "#1 done\n");
      assert.deepInclude(missing.outcome, { status: "failed" });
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
      const { lines } = yield* delivered(
        "first\nrepeat\n",
        "first\nrepeat\nmiddle\nrepeat\nlast\n",
      );
      assert.deepStrictEqual(lines, ["first", "repeat", "middle", "repeat", "last"]);
    }),
  );

  it.effect("lines a tail cut mid-line up with what the follow delivered", () =>
    Effect.gen(function* () {
      const { lines } = yield* delivered("alpha\nbeta\ngamma\n", "mma\nbeta\ndelta\n");
      assert.deepStrictEqual(lines, ["alpha", "beta", "gamma", "beta", "delta"]);
    }),
  );

  it.effect("says a failed build was refused space anywhere in its output, past its tail too", () =>
    Effect.gen(function* () {
      const noise = Arr.join(
        Arr.makeBy(40, (i) => `#7 1.${i} noise ${i}`),
        "\n",
      );
      for (const refusal of [
        "#6 1.647 dd: error writing '/fill': No space left on device",
        "#6 0.912 cp: cannot create regular file '/out': Disk quota exceeded",
        "ERROR: failed to solve: write /work/buildkit/x: no space left on device",
      ]) {
        // Only the live follow saw it: the harvested tail starts after it.
        const live = yield* delivered(`${refusal}\n${noise}\n`, `${noise}\nexit 1\n`, 1);
        assert.deepInclude(live.outcome, { status: "failed", sawOutOfSpace: true }, refusal);
        // Only the harvested tail had it: the follow missed it.
        const tail = yield* delivered("#1 start\n", `#1 start\n${refusal}\n`, 1);
        assert.deepInclude(tail.outcome, { status: "failed", sawOutOfSpace: true }, refusal);
      }
      const plain = yield* delivered(`${noise}\n`, `${noise}\nexit 1\n`, 1);
      assert.deepInclude(plain.outcome, { status: "failed", sawOutOfSpace: false });
    }),
  );
});
