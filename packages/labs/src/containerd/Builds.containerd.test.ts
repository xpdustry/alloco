import type { Ids } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { BuildDisks } from "@alloco/server/builds/BuildDisks.ts";
import { BuildKit, imageTag } from "@alloco/server/builds/BuildKit.ts";
import { Builds } from "@alloco/server/builds/BuildService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { decodeAccepted } from "#TestNode.ts";

import * as BuildGit from "./BuildGit.ts";
import * as Lab from "./Lab.ts";

const SOURCE = { repository: `https://${BuildGit.HOST}:${BuildGit.PORT}/app.git`, ref: "v1" };
const LAB_SECRET = "lab-s3cret-value";
const APP = {
  ...SOURCE,
  args: {
    LAB_VERSION: { value: "1" },
    LAB_TOKEN: { value: LAB_SECRET, secret: true },
    LAB_ONE: { value: "1", secret: true },
  },
};

const DOCKERFILE = `${BuildGit.BASE}
ARG LAB_VERSION
RUN --mount=type=secret,id=LAB_TOKEN,required=true --mount=type=secret,id=LAB_ONE,required=true test "$(cat /run/secrets/LAB_ONE)" = "$LAB_VERSION" && cat /run/secrets/LAB_TOKEN
COPY --chmod=755 reply /reply
ENTRYPOINT ["/bin/busybox", "nc", "-lk", "-p"]
`;

/** Serve a tagged TCP app over real Git HTTPS, including a build we can cancel. */
const withApp = Effect.fn("BuildsLab.withApp")(function* <A, E, R>(
  test: () => Effect.Effect<A, E, R>,
) {
  const dir = yield* Lab.scratch("git-");
  const app = `${dir}/app`;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(app);
  yield* BuildGit.git(app, ["init", "--quiet", "--initial-branch", "main"]);
  yield* BuildGit.runtime(app);
  yield* BuildGit.commit(app, "server", {
    Dockerfile: DOCKERFILE,
    reply: "#!/bin/sh\necho alloco\n",
  });
  yield* BuildGit.git(app, ["tag", "v1"]);
  yield* BuildGit.commit(app, "wait", { Dockerfile: `${BuildGit.BASE}RUN sleep 60\n` });
  yield* Lab.host("git", ["clone", "--quiet", "--bare", app, `${dir}/${BuildGit.HOST}/app.git`]);
  const ca = yield* BuildGit.certificates(dir);
  const worker = yield* BuildGit.trustingWorker(ca);
  return yield* Lab.live(
    () => Effect.scoped(Effect.andThen(BuildGit.gitServer(dir, worker, ""), test)),
    undefined,
    { workerImage: worker },
  );
});

const clean = Effect.gen(function* () {
  const engine = yield* Engine;
  const containers = yield* engine.listContainers({ [Label.kind]: "builder" });
  const helpers = yield* engine.listContainers({ [Label.kind]: "helper" });
  assert.deepStrictEqual(containers, []);
  assert.deepStrictEqual(helpers, []);
  const db = yield* ReadDb;
  const locks = yield* db.read(
    ReadSql.use((sql) => sql`SELECT * FROM operation_lock WHERE resource_key = 'node:builds'`),
  );
  assert.strictEqual(locks.length, 0);
});

/** A build's image goes with the installation that built it, as its containers and volumes do. */
const goneWithItsInstallation = Effect.fn("BuildsLab.goneWithItsInstallation")(function* (
  built: Ids.BuildId | undefined,
) {
  if (built === undefined) return assert.fail("nothing was built");
  const left = yield* Lab.ctr(["images", "ls", "-q", `name==${imageTag(built)}`]);
  assert.strictEqual(left, "", `${imageTag(built)} outlived its installation`);
});

layer(Lab.platform, { excludeTestServices: true })(
  "Lab 5: Git builds in rootless BuildKit",
  (it) => {
    it.effect(
      "builds a real Git app, loads its image and deploys it as a server made from the build",
      () =>
        withApp(() =>
          Effect.gen(function* () {
            const scene = yield* Lab.setUp("/etc/eula.txt");
            const buildKit = yield* BuildKit;
            assert.isTrue((yield* buildKit.probe).usable);
            const configured = yield* scene.send("/v1/system/builds", {
              method: "PUT",
              cookie: scene.cookie,
              json: {
                cpuMillis: 2000,
                memoryBytes: 4 * 1024 ** 3,
                diskBytes: 8 * 1024 ** 3,
                timeoutMinutes: 3,
                revision: 1,
              },
            });
            assert.strictEqual(configured.status, 200);
            const sent = yield* scene.send(`/v1/projects/${scene.project.id}/builds`, {
              method: "POST",
              cookie: scene.cookie,
              json: APP,
            });
            assert.strictEqual(sent.status, 202, canonicalJson(sent.json));
            const { operationId } = yield* decodeAccepted(sent.json);
            const builds = yield* Builds;
            const busy = yield* Effect.flip(
              builds.create(scene.admin, scene.project.id, { ...SOURCE, ref: "main" }),
            );
            assert.deepInclude(busy, { _tag: "Conflict", code: "build_busy" });
            const finished = yield* (yield* OperationRunner).awaitOperation(operationId);
            assert.strictEqual(finished.state, "done", finished.error ?? "");
            const [build] = (yield* builds.list(scene.admin, scene.project.id, { limit: 50 })).value
              .builds;
            assert.isDefined(build);
            if (build === undefined) return;
            const log = yield* builds.log(scene.admin, build.id, undefined);
            yield* Effect.logInfo("real Git build", build, log);
            assert.strictEqual(build.state, "succeeded", build.error ?? "");
            assert.deepStrictEqual(build.args, {
              LAB_ONE: { value: null, secret: true },
              LAB_TOKEN: { value: null, secret: true },
              LAB_VERSION: { value: "1", secret: false },
            });
            assert.notInclude(canonicalJson(log), LAB_SECRET);
            assert.include(canonicalJson(log), "too short or simple: LAB_ONE");
            assert.match(build.commit ?? "", /^[a-f0-9]{40}$/u);
            assert.isTrue(build.imageAvailable);
            const fs = yield* FileSystem.FileSystem;
            const { dir } = yield* Lab.settings;
            const shipped = yield* Lab.host("sh", [
              "-c",
              `cat ${dir}/node-*/engine/logs/${build.id}/*.log`,
            ]);
            assert.include(shipped, "[alloco_secret]");
            assert.notInclude(shipped, LAB_SECRET);
            assert.include(shipped, `stdout F Build ${build.id} succeeded`);
            yield* fs.writeFileString(
              `${dir}/git-build-evidence.json`,
              canonicalJson({ build, operation: finished, log }),
            );
            yield* clean;

            const unit = yield* Lab.created(scene, {
              name: "reply",
              kind: "app",
              process: {
                buildId: build.id,
                user: { uid: 1000, gid: 1000 },
                cmd: ["8080", "-e", "/reply"],
              },
              limits: { cpuMillis: 500, memoryMiB: 128, pidsLimit: 512 },
              start: true,
            });
            assert.strictEqual(unit.config?.process?.imageDigest, build.imageId);
            assert.strictEqual(unit.observedState, "running");
            const engine = yield* Engine;
            const [container] = yield* engine.listContainers({
              [Label.unit]: unit.id,
              [Label.kind]: "server",
            });
            assert.isDefined(container);
            if (container === undefined) return;
            assert.strictEqual((yield* engine.inspectContainer(container.id)).image, build.imageId);
            const reply = yield* Lab.eventually(
              Lab.exec(container.id, ["nc", "-w", "2", "127.0.0.1", "8080"]),
            );
            assert.strictEqual(reply, "alloco");

            const disks = yield* BuildDisks;
            const cacheDir = disks.cacheOf(scene.project.id);
            const measured = Effect.gen(function* () {
              const du = yield* Lab.host("sh", ["-c", `du -sb ${cacheDir} 2>/dev/null || true`]);
              const quota = yield* disks.cacheBytes;
              return { quota: Option.getOrNull(quota), du: du.trim() };
            });
            const operationRunner = yield* OperationRunner;
            const active = yield* builds.create(scene.admin, scene.project.id, {
              ...SOURCE,
              ref: "main",
            });
            yield* Lab.eventually(
              engine
                .listContainers({ [Label.operation]: active.operationId, [Label.step]: "2" })
                .pipe(
                  Effect.flatMap((found) =>
                    Effect.fromOption(
                      Option.fromNullishOr(found.find(({ state }) => state === "running")),
                    ),
                  ),
                ),
            );
            const before = yield* measured;
            const clearing = yield* builds.clearCache(scene.admin);
            const db = yield* ReadDb;
            yield* Lab.eventually(
              Effect.flatMap(
                db.read(
                  ReadSql.use(
                    (sql) => sql`
                      SELECT 1 FROM operation_step
                      WHERE operation_id = ${clearing} AND state = 'running'
                    `,
                  ),
                ),
                (rows) => Effect.fromOption(Option.fromNullishOr(rows[0])),
              ),
            );
            const during = yield* measured;
            assert.notStrictEqual(during.du, "", "the cache stays under a running build");
            yield* builds.cancel(scene.admin, active.buildId);
            const cleared = yield* operationRunner.awaitOperation(clearing);
            assert.strictEqual(cleared.state, "done", cleared.error ?? "");
            const after = yield* measured;
            assert.strictEqual(after.du, "");
            assert.include([0, null], after.quota);
            const server = yield* engine.inspectContainer(container.id);
            assert.strictEqual(server.state.running, true);
            assert.strictEqual(server.image, build.imageId);
            const again = yield* builds.create(scene.admin, scene.project.id, APP);
            const rebuilt = yield* operationRunner.awaitOperation(again.operationId);
            assert.strictEqual(rebuilt.state, "done", rebuilt.error ?? "");
            const refilled = yield* measured;
            yield* fs.writeFileString(
              `${dir}/clear-cache-evidence.json`,
              canonicalJson({ before, during, after, refilled }),
            );
            yield* Lab.noLockOrderViolations;
            return build.id;
          }),
        ).pipe(Effect.flatMap(goneWithItsInstallation)),
    );

    it.effect(
      "fails a missing Git ref and cancels a running BuildKit build, releasing all build resources",
      () =>
        withApp(() =>
          Effect.gen(function* () {
            const scene = yield* Lab.setUp("/etc/eula.txt");
            const builds = yield* Builds;
            const operationRunner = yield* OperationRunner;
            const { operationId: absent } = yield* builds.create(scene.admin, scene.project.id, {
              ...SOURCE,
              ref: "alloco-absent-ref-20261123",
            });
            // The operation fails as its build did.
            const missed = yield* operationRunner.awaitOperation(absent);
            assert.strictEqual(missed.state, "failed");
            assert.include(
              missed.error ?? "",
              "No branch or tag is named alloco-absent-ref-20261123",
            );
            assert.strictEqual(
              (yield* builds.list(scene.admin, scene.project.id, { limit: 50 })).value.builds[0]
                ?.state,
              "failed",
            );
            yield* clean;

            const { operationId: active } = yield* builds.create(scene.admin, scene.project.id, {
              ...SOURCE,
              ref: "main",
            });
            const engine = yield* Engine;
            yield* Lab.eventually(
              engine
                .listContainers({ [Label.operation]: active, [Label.step]: "2" })
                .pipe(
                  Effect.flatMap((containers) =>
                    Effect.fromOption(
                      Option.fromNullishOr(
                        containers.find((container) => container.state === "running"),
                      ),
                    ),
                  ),
                ),
            );
            const [build] = (yield* builds.list(scene.admin, scene.project.id, { limit: 50 })).value
              .builds;
            if (build === undefined) return yield* Effect.die("no active build");
            yield* builds.cancel(scene.admin, build.id);
            assert.strictEqual((yield* operationRunner.awaitOperation(active)).state, "done");
            assert.strictEqual((yield* builds.get(scene.admin, build.id)).value.state, "cancelled");
            yield* clean;
            yield* Lab.noLockOrderViolations;
          }),
        ),
    );
  },
);
