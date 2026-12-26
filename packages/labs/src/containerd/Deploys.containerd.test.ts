import { Builds, type Ids, Sources } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { BuildKit } from "@alloco/server/builds/BuildKit.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { decodeAccepted, done, ended, type Node } from "#TestNode.ts";

import * as BuildGit from "./BuildGit.ts";
import * as Lab from "./Lab.ts";

const SOURCE = { repository: `https://${BuildGit.HOST}:${BuildGit.PORT}/app.git`, ref: "main" };
const DOCKERFILE = `${BuildGit.BASE}
COPY --chmod=755 reply /reply
ENTRYPOINT ["/bin/busybox", "nc", "-lk", "-p"]
`;
type Files = Readonly<Record<string, string>>;
const saying = (word: string) => ({
  Dockerfile: DOCKERFILE,
  reply: `#!/bin/sh\necho ${word}\n`,
});

const withRepository = Effect.fn("DeploysLab.withRepository")(function* <A, E, R>(
  test: (
    push: (message: string, files: Files) => ReturnType<typeof BuildGit.commit>,
  ) => Effect.Effect<A, E, R>,
) {
  const dir = yield* Lab.scratch("git-");
  const app = `${dir}/app`;
  const bare = `${dir}/${BuildGit.HOST}/app.git`;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(app);
  yield* BuildGit.git(app, ["init", "--quiet", "--initial-branch", "main"]);
  yield* BuildGit.runtime(app);
  yield* BuildGit.commit(app, "one", saying("one"));
  yield* Lab.host("git", ["clone", "--quiet", "--bare", app, bare]);
  const push = Effect.fn("DeploysLab.push")(function* (message: string, files: Files) {
    const made = yield* BuildGit.commit(app, message, files);
    yield* BuildGit.git(app, ["push", "--quiet", bare, "main"]);
    return made;
  });
  const ca = yield* BuildGit.certificates(dir);
  const worker = yield* BuildGit.trustingWorker(ca);
  return yield* Lab.live(
    () => Effect.scoped(Effect.andThen(BuildGit.gitServer(dir, worker, ""), test(push))),
    undefined,
    { workerImage: worker },
  );
});

const deploy = Effect.fn("DeploysLab.deploy")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
  json: object = {},
) {
  const sent = yield* node.send(`/v1/units/${unit}/actions/deploy`, {
    method: "POST",
    cookie: node.cookie,
    json,
  });
  assert.strictEqual(sent.status, 200);
  const { operationId } = yield* as(Sources.DeployResult)(sent.json);
  return yield* ended(operationId);
});

const sourceOf = (node: Pick<Node, "send" | "cookie">, unit: Ids.UnitId) =>
  node.send(`/v1/units/${unit}/source`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) => as(Sources.UnitSourceSnapshot)(sent.json)),
    Effect.map((snapshot) => snapshot.source),
  );

const containerOf = Effect.fn("DeploysLab.containerOf")(function* (unit: Ids.UnitId) {
  const engine = yield* Engine;
  const [container] = yield* engine.listContainers({
    [Label.unit]: unit,
    [Label.kind]: "server",
  });
  return container === undefined ? assert.fail("the server has no container") : container.id;
});

const answer = (unit: Ids.UnitId) =>
  Lab.eventually(
    Effect.flatMap(containerOf(unit), (id) => Lab.exec(id, ["nc", "-w", "2", "127.0.0.1", "8080"])),
  );

layer(Lab.platform, { excludeTestServices: true })("Lab: deploying from Git", (it) => {
  it.effect("follows a branch through a new commit, a broken one and an undo", () =>
    withRepository((push) =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const buildKit = yield* BuildKit;
        const probe = yield* buildKit.probe;
        assert.isTrue(probe.usable, probe.detail);
        const sent = yield* scene.send(`/v1/projects/${scene.project.id}/builds`, {
          method: "POST",
          cookie: scene.cookie,
          json: SOURCE,
        });
        const { operationId } = yield* decodeAccepted(sent.json);
        yield* done(operationId);
        const listed = yield* scene.send(`/v1/projects/${scene.project.id}/builds`, {
          cookie: scene.cookie,
        });
        const { builds } = yield* as(Builds.BuildList)(listed.json);
        const unit = yield* Lab.created(scene, {
          name: "reply",
          kind: "app",
          process: { buildId: builds[0]?.id, cmd: ["8080", "-e", "/reply"] },
          limits: { cpuMillis: 500, memoryMiB: 128, pidsLimit: 512 },
          start: true,
        });
        const one = yield* answer(unit.id);
        assert.strictEqual(one, "one");

        const second = yield* push("two", saying("two"));
        const moved = yield* deploy(scene, unit.id);
        assert.strictEqual(moved.state, "done", moved.error ?? "");
        const two = yield* answer(unit.id);
        assert.strictEqual(two, "two");
        const onTwo = yield* sourceOf(scene, unit.id);
        assert.strictEqual(onTwo.current?.commit, second);

        const container = yield* containerOf(unit.id);
        const third = yield* push("broken", { Dockerfile: `${DOCKERFILE}RUN exit 3\n` });
        const broken = yield* deploy(scene, unit.id);
        assert.strictEqual(broken.state, "failed");
        const kept = yield* containerOf(unit.id);
        assert.strictEqual(kept, container, "a failed build does not touch the server");
        const still = yield* answer(unit.id);
        assert.strictEqual(still, "two");
        const afterBroken = yield* sourceOf(scene, unit.id);
        assert.deepInclude(afterBroken.deploy, { state: "failed", commit: third });

        const undone = yield* deploy(scene, unit.id, { undo: true });
        assert.strictEqual(undone.state, "done", undone.error ?? "");
        const back = yield* answer(unit.id);
        assert.strictEqual(back, "one");
        const onOne = yield* sourceOf(scene, unit.id);
        assert.isNull(onOne.previous);
        assert.deepInclude(onOne.source, { kind: "git", ref: "main" });

        yield* push("four", saying("four"));
        const fixed = yield* deploy(scene, unit.id);
        assert.strictEqual(fixed.state, "done", fixed.error ?? "");
        const onFour = yield* sourceOf(scene, unit.id);
        const four = yield* containerOf(unit.id);
        const engine = yield* Engine;
        yield* engine.removeImage(onFour.previous?.image ?? "");
        const gone = yield* deploy(scene, unit.id, { undo: true });
        assert.strictEqual(gone.state, "failed");
        assert.include(gone.error ?? "", "is not on this node");
        const running = yield* containerOf(unit.id);
        assert.strictEqual(running, four, "an undo to a missing image does not touch the server");
        const said = yield* answer(unit.id);
        assert.strictEqual(said, "four");
        assert.deepStrictEqual((yield* sourceOf(scene, unit.id)).previous, onFour.previous);
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );
});
