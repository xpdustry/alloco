import type { Ids } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { BuildKit, imageTag } from "@alloco/server/builds/BuildKit.ts";
import { Builds } from "@alloco/server/builds/Builds.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { decodeAccepted } from "#TestNode.ts";

import * as BuildGit from "./BuildGit.ts";
import { ALPINE } from "./CheckoutImages.ts";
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

/** Its context is empty, so its files come from the text itself. */
const OWN_DOCKERFILE = `FROM mirror.gcr.io/library/${ALPINE}
ARG LAB_VERSION
COPY --chmod=755 <<REPLY /reply
#!/bin/sh
echo "it's \${LAB_VERSION} of its own"
REPLY
ENTRYPOINT ["/bin/busybox", "nc", "-lk", "-p"]
`;

/** Serves a tagged TCP app over real Git HTTPS. */
const withApp = Effect.fn("BuildsLab.withApp")(function* <A, E, R>(
  test: (dirs: Lab.NodeDirs) => Effect.Effect<A, E, R>,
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
    (dirs) => Effect.scoped(Effect.andThen(BuildGit.gitServer(dir, worker, ""), test(dirs))),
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
        withApp(({ root }) =>
          Effect.gen(function* () {
            const scene = yield* Lab.setUp("/etc/eula.txt");
            const buildKit = yield* BuildKit;
            assert.isTrue((yield* buildKit.probe).usable);
            const configured = yield* scene.send.put("/api/system/builds", scene.cookie, {
              cpuMillis: 2000,
              memoryBytes: 4 * 1024 ** 3,
              diskBytes: 8 * 1024 ** 3,
              timeoutMinutes: 3,
              revision: 1,
            });
            assert.strictEqual(configured.status, 200);
            const sent = yield* scene.send.post(
              `/api/projects/${scene.project.id}/builds`,
              scene.cookie,
              APP,
            );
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
            assert.include(canonicalJson(log), "too short or simple, or too long: LAB_ONE");
            assert.match(build.commit ?? "", /^[a-f0-9]{40}$/u);
            assert.isTrue(build.imageAvailable);
            const shipped = yield* Lab.host("sh", [
              "-c",
              `cat ${root}/engine/logs/${build.id}/*.log`,
            ]);
            assert.include(shipped, "[alloco_secret]");
            assert.notInclude(shipped, LAB_SECRET);
            assert.include(shipped, `stdout F Build ${build.id} succeeded`);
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

            const asked = yield* scene.send.post(
              `/api/units/${unit.id}/actions/deploy`,
              scene.cookie,
              { source: { kind: "dockerfile", dockerfileContent: OWN_DOCKERFILE } },
            );
            assert.strictEqual(asked.status, 200, canonicalJson(asked.json));
            const own = yield* decodeAccepted(asked.json);
            const deployed = yield* (yield* OperationRunner).awaitOperation(own.operationId);
            assert.strictEqual(deployed.state, "done", deployed.error ?? "");
            const answered = yield* Lab.eventually(
              Effect.gen(function* () {
                const [now] = yield* engine.listContainers({
                  [Label.unit]: unit.id,
                  [Label.kind]: "server",
                });
                if (now === undefined) return yield* Effect.fail("no container yet");
                return yield* Lab.exec(now.id, ["nc", "-w", "2", "127.0.0.1", "8080"]);
              }),
            );
            assert.strictEqual(answered, "it's 1 of its own");
            yield* clean;

            yield* Lab.noLockOrderViolations;
            return build.id;
          }),
        ).pipe(Effect.flatMap(goneWithItsInstallation)),
    );
  },
);
