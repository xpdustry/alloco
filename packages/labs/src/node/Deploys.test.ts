import { Access, type Catalog, Ids, Sources } from "@alloco/contract";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import type * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, inviteBob, jsonText, signIn } from "@alloco/server/api/TestHttp.ts";
import { imageTag } from "@alloco/server/builds/BuildKit.ts";
import { Builds } from "@alloco/server/builds/Builds.ts";
import * as FakeBuildKit from "@alloco/server/builds/FakeBuildKit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import * as ImageCollector from "@alloco/server/units/ImageCollector.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  created,
  decodeAccepted,
  done,
  edited,
  ended,
  type Node,
  powered,
  unitOf,
  onNode,
  status,
  volumeIn,
} from "#TestNode.ts";

const SOURCE = { repository: "https://github.com/acme/app", ref: "main" };
const OTHER = "registry.example/web:1";
const NEXT = "registry.example/web:2";
const USER = { uid: 10_001, gid: 10_001 };

const buildOnce = Effect.fn("buildOnce")(function* (node: Node, source: object = SOURCE) {
  const sent = yield* node.send.post(
    `/api/projects/${node.project.id}/builds`,
    node.cookie,
    source,
  );
  yield* status(sent, 202);
  const { operationId } = yield* decodeAccepted(sent.json);
  yield* done(operationId);
  const [row] = yield* TestAccess.select`SELECT id FROM build WHERE operation_id = ${operationId}`;
  return Ids.BuildId.make(String(row?.[0]));
});

const built = Effect.fn("built")(function* (node: Node, kind: Catalog.UnitKind = "app") {
  const buildId = yield* buildOnce(node);
  return yield* created(node, {
    name: "web",
    kind,
    process: { buildId, user: USER, cmd: ["serve"] },
    start: true,
  });
});

const ask = (node: Pick<Node, "send" | "cookie">, unit: Ids.UnitId, json: object = {}) =>
  node.send.post(`/api/units/${unit}/actions/deploy`, node.cookie, json);

const deploy = Effect.fn("deploy")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
  json: object = {},
) {
  // The clock stands still in a test, and deploys are told apart by when they were asked for.
  yield* TestClock.adjust("1 millis");
  const sent = yield* ask(node, unit, json);
  yield* status(sent, 200);
  return yield* as(Sources.DeployResult)(sent.json);
});

const sourceOf = Effect.fn("sourceOf")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
) {
  const sent = yield* node.send.get(`/api/units/${unit}/source`, node.cookie);
  yield* status(sent, 200);
  return (yield* as(Sources.UnitSourceSnapshot)(sent.json)).source;
});

const processOf = (unit: Catalog.Unit) => unit.config?.process;

const running = Effect.gen(function* () {
  const made = yield* (yield* FakeEngine.FakeEngineControl).created;
  return made.findLast(({ resolved }) => resolved.labels["alloco.kind"] === "server")?.resolved
    .image;
});

type Helper = (resolved: Resolved) => Effect.Effect<Option.Option<TestWorker.Outcome>>;

/** Holds the BuildKit run of every build after the first until `go`. */
const holding = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const go = yield* Deferred.make<void>();
  let builds = 0;
  const onHelper: Helper = (resolved) => {
    if (!FakeBuildKit.isBuildKit(resolved)) return Effect.succeedNone;
    builds += 1;
    return builds === 1
      ? Effect.succeedNone
      : Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(go)),
          Effect.as(Option.none()),
        );
  };
  return { onHelper, started: Deferred.await(started), go: Deferred.succeed(go, undefined) };
});

/** Fails the BuildKit run of the builds after the first, for as long as `broken` says. */
const breaking = (broken: () => boolean): Helper => {
  let builds = 0;
  return (resolved) => {
    if (!FakeBuildKit.isBuildKit(resolved)) return Effect.succeedNone;
    builds += 1;
    return Effect.succeed(
      builds > 1 && broken()
        ? Option.some({ exitCode: 1, logs: "Dockerfile:3 ERROR: exit code 2" })
        : Option.none(),
    );
  };
};

const landed = Effect.fn("landed")(function* ({ operationId }: Sources.DeployResult) {
  const outcome = yield* ended(operationId);
  assert.strictEqual(outcome.state, "done", outcome.error ?? "");
});

const land = Effect.fn("land")(function* (...args: Parameters<typeof deploy>) {
  const result = yield* deploy(...args);
  yield* landed(result);
  return result;
});

const cancel = (node: Node, { operationId }: Sources.DeployResult) =>
  node.send.post(`/api/operations/${operationId}/cancel`, node.cookie);

const commitOf = ({ buildId }: Sources.DeployResult) =>
  buildId === null ? assert.fail("the deploy builds") : FakeBuildKit.fakeCommit(buildId);

layer(TestStore.platform, { buildPerTest: true })("labs/node/Deploys", (it) => {
  it.effect.each(["app", "game"] as const)(
    "builds the followed branch and restarts an existing %s on it, then goes back one step",
    (kind) =>
      onNode(function* (node) {
        const unit = yield* built(node, kind);
        const before = yield* sourceOf(node, unit.id);
        assert.deepInclude(before.source, { kind: "git", ...SOURCE });
        assert.isNull(before.previous);
        assert.isNull(before.deploy);

        const first = yield* deploy(node, unit.id);
        yield* landed(first);
        yield* TestLifecycle.started(unit.id);
        const after = yield* sourceOf(node, unit.id);
        assert.strictEqual(after.current?.buildId, first.buildId);
        assert.strictEqual(after.current?.commit, commitOf(first));
        assert.strictEqual(after.previous?.buildId, before.current?.buildId);
        assert.deepInclude(after.deploy, { state: "done", undo: false, error: null });
        const moved = yield* unitOf(node, unit.id);
        assert.notStrictEqual(moved.runtime.runId, unit.runtime.runId);
        assert.deepStrictEqual(processOf(moved)?.cmd, ["serve"]);
        assert.isAbove(moved.revision, unit.revision);
        const seen1 = yield* running;
        assert.strictEqual(seen1, after.current?.imageDigest);

        const undone = yield* deploy(node, unit.id, { undo: true });
        assert.isNull(undone.buildId);
        yield* ended(undone.operationId);
        yield* TestLifecycle.started(unit.id);
        const back = yield* sourceOf(node, unit.id);
        assert.strictEqual(back.current?.buildId, before.current?.buildId);
        assert.isNull(back.previous, "an undo goes one step back only");
        const seen2 = yield* running;
        assert.strictEqual(seen2, before.current?.imageDigest);
        const again = yield* ask(node, unit.id, { undo: true });
        assert.strictEqual(again.status, 422);
        const history =
          yield* TestAccess.select`SELECT json_extract(detail_json, '$.undo'), json_extract(detail_json, '$.commit')
              FROM history_entry WHERE verb = 'unit.deploy' ORDER BY rowid`;
        assert.deepStrictEqual(history, [
          [null, after.current?.commit],
          [1, before.current?.commit],
        ]);
        const late = yield* cancel(node, undone);
        assert.strictEqual(late.status, 409, "nothing is left to cancel");
      }),
  );

  it.effect("stops offering a build whose image is gone when the engine comes back", () =>
    onNode(function* (node) {
      const lost = yield* buildOnce(node);
      const kept = yield* buildOnce(node);
      yield* (yield* Engine).removeImage(imageTag(lost));
      yield* TestLifecycle.engineDown;
      yield* TestLifecycle.engineUp;
      const page = { limit: 50, deployable: true };
      const { value } = yield* (yield* Builds).list(node.admin, node.project.id, page);
      assert.deepStrictEqual(
        value.builds.map(({ id }) => id),
        [kept],
      );
    }),
  );

  it.effect("runs a build in its own project alone", () =>
    onNode(function* (node) {
      const buildId = yield* buildOnce(node);
      const other = yield* TestAccess.project(node.org, "other");
      const sent = yield* node.send.post(`/api/projects/${other}/units`, node.cookie, {
        name: "web",
        kind: "app",
        process: { buildId, user: USER, cmd: ["serve"] },
      });
      yield* status(sent, 422);
      const refused = yield* jsonText(sent.json);
      assert.include(refused, "is not a build of this project");
    }),
  );

  it.effect("a failed build leaves the server alone and shows why", () => {
    const state = { broken: true };
    return onNode(
      function* (node) {
        const unit = yield* built(node);
        const failed = yield* deploy(node, unit.id);
        const outcome = yield* ended(failed.operationId);
        assert.strictEqual(outcome.state, "failed");
        const now = yield* unitOf(node, unit.id);
        assert.strictEqual(now.runtime.runId, unit.runtime.runId);
        assert.strictEqual(now.revision, unit.revision);
        assert.deepStrictEqual(processOf(now), processOf(unit));
        const shown = yield* sourceOf(node, unit.id);
        assert.isNull(shown.previous);
        assert.deepInclude(shown.deploy, { state: "failed", buildId: failed.buildId });
        assert.include(shown.deploy?.error ?? "", "Dockerfile:3 ERROR");
        const locks = yield* TestAccess.select`SELECT * FROM operation_lock`;
        assert.deepStrictEqual(locks, []);

        state.broken = false;
        const fixed = yield* deploy(node, unit.id);
        yield* landed(fixed);
        assert.strictEqual((yield* sourceOf(node, unit.id)).current?.buildId, fixed.buildId);
      },
      { onHelper: breaking(() => state.broken) },
    );
  });

  it.effect("waits for the build before it, and only the newest waiting deploy is built", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* onNode(
        function* (node) {
          const unit = yield* built(node);
          const building = yield* deploy(node, unit.id);
          yield* started;
          const waiting = yield* deploy(node, unit.id);
          assert.notStrictEqual(waiting.operationId, building.operationId);
          assert.strictEqual((yield* sourceOf(node, unit.id)).deploy?.state, "waiting");
          const repeated = yield* deploy(node, unit.id);
          assert.strictEqual(repeated.operationId, waiting.operationId);

          const newest = yield* deploy(node, unit.id, {
            source: { kind: "git", ...SOURCE, ref: "next" },
          });
          yield* go;
          yield* TestClock.adjust("1 second");
          yield* landed(building);
          const replaced = yield* ended(waiting.operationId);
          assert.strictEqual(replaced.state, "cancelled");
          assert.include(replaced.error ?? "", "newer deploy replaced");
          yield* TestClock.adjust("1 second");
          yield* landed(newest);
          const now = yield* sourceOf(node, unit.id);
          assert.deepInclude(now.source, { kind: "git", ref: "next" });
          assert.strictEqual(now.current?.buildId, newest.buildId);
          assert.strictEqual(now.previous?.buildId, building.buildId);
          const unbuilt =
            yield* TestAccess.select`SELECT commit_sha, outcome FROM build WHERE id = ${waiting.buildId}`;
          assert.deepStrictEqual(unbuilt, [[null, "cancelled"]]);
        },
        { onHelper },
      );
    }),
  );

  it.effect("a build that ends after an undo does not land over it", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* onNode(
        function* (node) {
          const unit = yield* built(node);
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(OTHER);
          const first = yield* sourceOf(node, unit.id);
          yield* edited(node, unit.id, { process: { image: OTHER } });
          yield* edited(node, unit.id, { process: { buildId: first.current?.buildId } });
          const building = yield* deploy(node, unit.id);
          yield* started;
          const undone = yield* deploy(node, unit.id, { undo: true });
          yield* landed(undone);
          yield* go;
          const late = yield* ended(building.operationId);
          assert.strictEqual(late.state, "cancelled");
          assert.include(late.error ?? "", "newer deploy is already on the server");
          assert.strictEqual((yield* sourceOf(node, unit.id)).current?.image, OTHER);
        },
        { onHelper },
      );
    }),
  );

  it.effect("deploys another tag of a registry image, and undoes", () =>
    onNode(function* (node) {
      const control = yield* FakeEngine.FakeEngineControl;
      yield* control.addImage(OTHER);
      yield* control.addImage(NEXT);
      const unit = yield* created(node, {
        name: "web",
        kind: "app",
        process: { image: OTHER, user: USER, cmd: ["serve"] },
        start: true,
      });
      const moved = yield* deploy(node, unit.id, { source: { kind: "image", image: NEXT } });
      yield* landed(moved);
      const now = yield* sourceOf(node, unit.id);
      assert.deepStrictEqual(now.source, { kind: "image", image: NEXT });
      assert.strictEqual(now.previous?.image, OTHER);

      const missing = yield* deploy(node, unit.id, {
        source: { kind: "image", image: "registry.example/none:1" },
      });
      assert.strictEqual((yield* ended(missing.operationId)).state, "failed");
      assert.strictEqual((yield* sourceOf(node, unit.id)).current?.image, NEXT);

      yield* land(node, unit.id, { undo: true });
      assert.strictEqual((yield* sourceOf(node, unit.id)).current?.image, OTHER);
    }),
  );

  it.effect("moves a server from Git to a Dockerfile of its own, edits it and goes back", () =>
    onNode(function* (node) {
      const control = yield* FakeEngine.FakeEngineControl;
      yield* control.addImage(OTHER);
      const unit = yield* built(node);
      const unknown = yield* ask(node, unit.id, { source: { kind: "dockerfile" } });
      assert.strictEqual(unknown.status, 422, "there is no Dockerfile to build again yet");

      const one = "FROM alpine:3.23\nRUN echo one\n";
      const two = "FROM alpine:3.23\nRUN echo two\n";
      const args = { MODE: { value: "fast" } };
      const first = yield* land(node, unit.id, {
        source: { kind: "dockerfile", dockerfileContent: one, args },
      });
      const moved = yield* sourceOf(node, unit.id);
      assert.deepStrictEqual(moved.source, { kind: "dockerfile", dockerfileContent: one });
      assert.deepInclude(moved.current, { buildId: first.buildId, ref: null, commit: null });
      assert.deepStrictEqual(processOf(yield* unitOf(node, unit.id))?.cmd, ["serve"]);

      const again = yield* land(node, unit.id);
      assert.notStrictEqual(again.buildId, first.buildId);
      const { value: rebuilt } = yield* (yield* Builds).get(
        node.admin,
        again.buildId ?? assert.fail("an empty deploy builds the Dockerfile again"),
      );
      assert.deepInclude(rebuilt, { repository: null, ref: null, dockerfileContent: one });
      assert.deepStrictEqual(rebuilt.args, { MODE: { value: "fast", secret: false } });

      yield* land(node, unit.id, { source: { kind: "dockerfile", dockerfileContent: two } });
      yield* land(node, unit.id, { undo: true });
      const back = yield* sourceOf(node, unit.id);
      assert.deepStrictEqual(back.source, { kind: "dockerfile", dockerfileContent: one });

      yield* land(node, unit.id, { source: { kind: "image", image: OTHER } });
      assert.deepStrictEqual((yield* sourceOf(node, unit.id)).source, {
        kind: "image",
        image: OTHER,
      });
      yield* land(node, unit.id, { source: { kind: "git", ...SOURCE } });
      assert.deepInclude((yield* sourceOf(node, unit.id)).source, { kind: "git", ...SOURCE });
    }),
  );

  it.effect("goes back to Git from a Dockerfile that built the same image", () =>
    onNode(
      function* (node) {
        const unit = yield* built(node);
        const before = yield* sourceOf(node, unit.id);
        const dockerfileContent = "FROM alpine:3.23\n";
        yield* land(node, unit.id, { source: { kind: "dockerfile", dockerfileContent } });
        const moved = yield* sourceOf(node, unit.id);
        assert.strictEqual(moved.current?.imageDigest, before.current?.imageDigest);
        assert.deepStrictEqual(moved.source, { kind: "dockerfile", dockerfileContent });
        yield* land(node, unit.id, { undo: true });
        assert.deepStrictEqual((yield* sourceOf(node, unit.id)).source, before.source);
      },
      { buildKit: FakeBuildKit.layerCached },
    ),
  );

  it.effect("an undo skips the images that never became ready", () =>
    onNode(function* (node) {
      const control = yield* FakeEngine.FakeEngineControl;
      const images = [OTHER, NEXT, "registry.example/web:3"] as const;
      for (const image of images) yield* control.addImage(image);
      const to = Effect.fn("to")(function* (image: string) {
        const result = yield* land(node, unit.id, { source: { kind: "image", image } });
        yield* TestLifecycle.started(unit.id);
        return result;
      });
      const unit = yield* created(node, {
        name: "web",
        kind: "app",
        process: { image: OTHER, user: USER, cmd: ["serve"] },
        start: true,
      });
      // These images have no HEALTHCHECK, so no run is ready from here on.
      yield* edited(node, unit.id, {
        process: { readiness: { type: "docker", timeoutSeconds: 10 } },
      });
      yield* to(NEXT);
      const last = yield* to(images[2]);
      assert.strictEqual((yield* sourceOf(node, unit.id)).previous?.image, OTHER);

      const early = yield* unitOf(node, unit.id);
      assert.deepInclude(early.runtime, {
        ready: false,
        readyLate: false,
        deployId: last.operationId,
      });
      yield* TestClock.adjust("11 seconds");
      const late = yield* unitOf(node, unit.id);
      assert.deepInclude(late.runtime, { ready: false, readyLate: true });

      yield* to(OTHER);
      const back = yield* sourceOf(node, unit.id);
      assert.strictEqual(back.current?.image, OTHER);
      assert.isNull(back.previous, "the image to go back to is the current one again");
      const same = yield* to(OTHER);
      assert.strictEqual((yield* unitOf(node, unit.id)).runtime.deployId, same.operationId);
      yield* edited(node, unit.id, { process: { image: NEXT } });
      assert.isNull((yield* unitOf(node, unit.id)).runtime.deployId);
    }),
  );

  it.effect("a cancelled deploy stops its build and leaves the server alone", () =>
    Effect.gen(function* () {
      const { onHelper, started } = yield* holding;
      yield* onNode(
        function* (node) {
          const unit = yield* built(node);
          const asked = yield* deploy(node, unit.id);
          yield* started;
          const sent = yield* cancel(node, asked);
          yield* status(sent, 200);
          yield* TestClock.adjust("1 second");
          const outcome = yield* ended(asked.operationId);
          assert.strictEqual(outcome.state, "cancelled");
          const shown = yield* sourceOf(node, unit.id);
          assert.strictEqual(shown.deploy?.state, "cancelled");
          assert.strictEqual((yield* unitOf(node, unit.id)).revision, unit.revision);
        },
        { onHelper },
      );
    }),
  );

  it.effect("keeps the image an undo goes back to from both image cleanups", () =>
    onNode(function* (node) {
      const control = yield* FakeEngine.FakeEngineControl;
      yield* control.addImage(OTHER);
      yield* control.addImage(NEXT);
      const unit = yield* built(node);
      const first = (yield* sourceOf(node, unit.id)).current;
      yield* land(node, unit.id);
      yield* Effect.forEach([1, 2, 3, 4, 5, 6], () => buildOnce(node), {
        concurrency: 1,
        discard: true,
      });
      yield* land(node, unit.id, { undo: true });
      assert.strictEqual((yield* sourceOf(node, unit.id)).current?.buildId, first?.buildId);

      yield* edited(node, unit.id, { process: { image: OTHER } });
      yield* powered(node, unit.id, "restart");
      const pulled = (yield* sourceOf(node, unit.id)).current?.imageDigest ?? "";
      yield* edited(node, unit.id, { process: { buildId: first?.buildId } });
      const collector = yield* ImageCollector.ImageCollector;
      const letGo = Effect.gen(function* () {
        return (yield* collector.collect).unwanted.length;
      });
      const seen3 = yield* letGo;
      assert.strictEqual(seen3, 0);
      yield* land(node, unit.id, { undo: true });
      assert.strictEqual((yield* sourceOf(node, unit.id)).current?.imageDigest, pulled);
      yield* edited(node, unit.id, { process: { image: NEXT } });
      yield* powered(node, unit.id, "restart");
      yield* edited(node, unit.id, { process: { buildId: first?.buildId } });
      yield* powered(node, unit.id, "restart");
      const seen4 = yield* letGo;
      assert.isAbove(seen4, 0, "an image two steps back is let go");
    }),
  );

  it.effect("lets an operator deploy, cancel and undo, and only an editor change the source", () =>
    onNode(function* (node) {
      const unit = yield* built(node);
      yield* inviteBob(node.send, node.cookie, Access.unitScope(unit.id), Access.OPERATOR_ROLE_ID);
      const bob = { send: node.send, cookie: yield* signIn(node.send, "bob") };
      const latest = yield* deploy(bob, unit.id);
      yield* landed(latest);
      yield* land(bob, unit.id, { undo: true });
      const source = { kind: "git", ...SOURCE, ref: "next" };
      assert.strictEqual((yield* ask(bob, unit.id, { source })).status, 403);
      const [row] = yield* TestAccess.select`SELECT actor FROM build WHERE id = ${latest.buildId}`;
      const [person] = yield* TestAccess.select`SELECT id FROM person WHERE username = 'bob'`;
      assert.strictEqual(row?.[0], `person:${String(person?.[0])}`);
    }),
  );

  it.effect("shows the source only to who may read the configuration", () =>
    onNode(function* (node) {
      const unit = yield* built(node);
      const role = yield* node.send.post(
        `/api/orgs/${node.project.organisationId}/roles`,
        node.cookie,
        { name: "Watcher", permissions: [] },
      );
      const text = yield* jsonText(role.json);
      assert.isBelow(role.status, 300, text);
      const { id } = yield* as(Access.Role)(role.json);
      yield* inviteBob(node.send, node.cookie, Access.unitScope(unit.id), id);
      const cookie = yield* signIn(node.send, "bob");
      const seen = yield* node.send.get(`/api/units/${unit.id}`, cookie);
      assert.strictEqual(seen.status, 200);
      const sent = yield* node.send.get(`/api/units/${unit.id}/source`, cookie);
      assert.strictEqual(sent.status, 403);
    }),
  );

  /** A server on OTHER that goes back once an image fails, and the volume it writes to. */
  const watched = Effect.fn("watched")(function* (node: Node, backups = true) {
    const control = yield* FakeEngine.FakeEngineControl;
    for (const image of [OTHER, NEXT]) yield* control.addImage(image);
    const volume = yield* volumeIn(node, node.project.id, "data");
    const { id } = yield* created(node, {
      name: "web",
      kind: "app",
      process: { image: OTHER, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
      mounts: [{ volumeId: volume.id, target: "/data" }],
      start: true,
    });
    const rollback = { watchSeconds: 60, backups };
    const { config } = yield* edited(node, id, { rollback });
    assert.deepStrictEqual(config?.rollback, rollback);
    return id;
  });

  const NEW = { source: { kind: "image", image: NEXT } };

  const watching = Effect.fn("watching")(function* (node: Node, unit: Ids.UnitId, json: object) {
    const asked = yield* deploy(node, unit, json);
    yield* TestClock.adjust("10 millis").pipe(
      Effect.andThen(sourceOf(node, unit)),
      Effect.repeat({ until: ({ deploy: last }) => last?.state === "watching", times: 200 }),
    );
    return asked;
  });

  /** Crashes the server `after` that long, while the engine cannot tell. */
  const offline = Effect.fn("offline")(function* (unit: Ids.UnitId, after: Duration.Input) {
    const container = yield* TestLifecycle.containerOf(unit);
    yield* TestLifecycle.engineDown;
    yield* TestClock.adjust(after);
    yield* TestLifecycle.exits(container, { exitCode: 1 });
    yield* TestClock.adjust("40 seconds");
    yield* TestLifecycle.engineUp;
    yield* TestClock.adjust("5 seconds");
  });

  const alerts = TestAccess.select`SELECT kind, resolved_at IS NULL FROM alert
    WHERE kind = 'deploy_rolled_back'`;

  it.effect("goes back once when the new image crashes, and keeps a backup from before it", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const asked = yield* watching(node, unit, NEW);
      yield* TestClock.adjust("30 seconds");
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("2 seconds");
      yield* TestClock.adjust("30 seconds");
      const { state, error } = yield* ended(asked.operationId);
      assert.strictEqual(state, "failed");
      const [backup] = yield* TestAccess.select`SELECT id, kind, state FROM backup`;
      assert.deepStrictEqual(backup?.slice(1), ["safety", "done"]);
      assert.strictEqual(
        error,
        [
          "The new image crashed after it was ready",
          `The server went back to ${OTHER}.`,
          "Its volumes keep what the new image wrote.",
          `Safety backups: ${String(backup?.[0])}.`,
        ].join("\n"),
      );
      const { current, previous } = yield* sourceOf(node, unit);
      assert.strictEqual(current?.image, OTHER);
      assert.isNull(previous);
      assert.isTrue((yield* unitOf(node, unit)).runtime.ready);
      assert.deepStrictEqual(yield* alerts, [["deploy_rolled_back", 1]]);

      const again = yield* watching(node, unit, NEW);
      assert.deepStrictEqual(yield* alerts, [["deploy_rolled_back", 0]]);
      yield* TestClock.adjust("62 seconds");
      yield* landed(again);
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, NEXT);
    }),
  );

  it.effect("says when the previous image is not ready either, and stops there", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      // These images have no HEALTHCHECK, so no run is ready from here on.
      yield* edited(node, unit, { process: { readiness: { type: "docker", timeoutSeconds: 10 } } });
      const asked = yield* watching(node, unit, NEW);
      yield* TestClock.adjust("12 seconds");
      yield* TestLifecycle.started(unit);
      yield* TestClock.adjust("12 seconds");
      const { state, error } = yield* ended(asked.operationId);
      assert.strictEqual(state, "failed");
      assert.match(error ?? "", /^The new image was not ready in time/u);
      assert.match(error ?? "", /went back to \S+, but that one was not ready in time.* too\./u);
      const tried = yield* TestAccess.select`SELECT count(*) FROM history_entry
        WHERE verb = 'unit.deploy'`;
      assert.deepStrictEqual(tried, [[2]], "the deploy, then one undo");
    }),
  );

  it.effect("leaves a server alone that someone stops or deploys while it is watched", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const first = yield* watching(node, unit, NEW);
      const second = yield* watching(node, unit, { source: { kind: "image", image: OTHER } });
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* ended(first.operationId)).state, "cancelled");
      yield* powered(node, unit, "stop");
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* ended(second.operationId)).state, "cancelled");
      yield* land(node, unit, NEW);
      yield* land(node, unit, { source: { kind: "image", image: OTHER } });
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, OTHER);
      assert.deepStrictEqual(yield* alerts, []);
    }),
  );

  it.effect("asked again while it watches, starts anew and can still go back", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const first = yield* watching(node, unit, NEW);
      const again = yield* watching(node, unit, NEW);
      assert.notStrictEqual(again.operationId, first.operationId);
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* ended(first.operationId)).state, "cancelled");
      yield* TestClock.adjust("12 seconds");
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("2 seconds");
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* ended(again.operationId)).state, "failed");
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, OTHER);
    }),
  );

  it.effect("keeps an image that crashes only after its watch", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const asked = yield* watching(node, unit, NEW);
      yield* offline(unit, "70 seconds");
      yield* landed(asked);
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, NEXT);
    }),
  );

  it.effect("goes back from a crash during the watch that the engine was offline for", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const asked = yield* watching(node, unit, NEW);
      yield* offline(unit, "30 seconds");
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* ended(asked.operationId)).state, "failed");
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, OTHER);
    }),
  );

  it.effect("does not go back past another name for the image that ran", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      yield* TestClock.adjust("10 millis");
      const next = yield* watching(node, unit, NEW);
      yield* TestClock.adjust("62 seconds");
      yield* landed(next);
      const alias = "registry.example/web:latest";
      const { id, repoDigests } = yield* (yield* Engine).inspectImage(NEXT);
      yield* (yield* FakeEngine.FakeEngineControl).addImage(alias, { id, repoDigests });
      const asked = yield* watching(node, unit, { source: { kind: "image", image: alias } });
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("30 seconds");
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual((yield* ended(asked.operationId)).state, "failed");
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, alias);
    }),
  );

  it.effect("does not wait for a server that waits for another", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const { id: needed } = yield* created(node, {
        name: "db",
        kind: "app",
        process: { image: OTHER, user: USER, cmd: ["serve"] },
      });
      yield* powered(node, unit, "stop");
      yield* edited(node, unit, { startsAfter: [needed] });
      yield* node.send.post(`/api/units/${unit}/actions/start`, node.cookie);
      yield* TestClock.adjust("10 millis").pipe(
        Effect.andThen(unitOf(node, unit)),
        Effect.repeat({ until: ({ observedState }) => observedState === "waiting", times: 200 }),
      );
      const asked = yield* deploy(node, unit, NEW);
      yield* TestClock.adjust("2 seconds");
      yield* landed(asked);
      assert.strictEqual((yield* unitOf(node, unit)).observedState, "waiting");
    }),
  );

  /** A server on NEXT, ready, whose check then answers as `health` says. */
  const checked = Effect.fn("checked")(function* (node: Node) {
    const control = yield* FakeEngine.FakeEngineControl;
    const unit = yield* watched(node);
    yield* edited(node, unit, { process: { readiness: { type: "docker", timeoutSeconds: 60 } } });
    const asked = yield* watching(node, unit, NEW);
    const container = yield* TestLifecycle.containerOf(unit);
    const health = (now: string) => control.setHealth(container, now);
    yield* health("healthy");
    yield* TestClock.adjust("2 seconds");
    assert.isTrue((yield* unitOf(node, unit)).runtime.ready);
    return { unit, asked, health };
  });

  it.effect("goes back when the image stops passing its check, but not for one failure", () =>
    onNode(function* (node) {
      const { unit, asked, health } = yield* checked(node);
      yield* health("unhealthy");
      yield* TestClock.adjust("7 seconds");
      yield* health("healthy");
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual((yield* sourceOf(node, unit)).deploy?.state, "watching");
      yield* health("unhealthy");
      yield* TestClock.adjust("17 seconds");
      yield* TestLifecycle.started(unit);
      const back = yield* TestLifecycle.containerOf(unit);
      yield* (yield* FakeEngine.FakeEngineControl).setHealth(back, "healthy");
      yield* TestClock.adjust("20 seconds");
      const { state, error } = yield* ended(asked.operationId);
      assert.strictEqual(state, "failed");
      assert.match(error ?? "", /^The new image stopped passing its readiness check \(/u);
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, OTHER);
    }),
  );

  it.effect("does not pass an image whose check fails as the watch ends", () =>
    onNode(function* (node) {
      const { unit, asked, health } = yield* checked(node);
      yield* TestClock.adjust("52 seconds");
      yield* health("unhealthy");
      yield* TestClock.adjust("8 seconds");
      assert.strictEqual((yield* sourceOf(node, unit)).deploy?.state, "watching");
      yield* health("healthy");
      yield* TestClock.adjust("10 seconds");
      yield* landed(asked);
    }),
  );

  it.effect("goes back from a crash after the watch ended on a failing check", () =>
    onNode(function* (node) {
      const { unit, asked, health } = yield* checked(node);
      yield* TestClock.adjust("52 seconds");
      yield* health("unhealthy");
      yield* TestClock.adjust("8 seconds");
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("2 seconds");
      yield* TestLifecycle.started(unit);
      const back = yield* TestLifecycle.containerOf(unit);
      yield* (yield* FakeEngine.FakeEngineControl).setHealth(back, "healthy");
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual((yield* ended(asked.operationId)).state, "failed");
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, OTHER);
    }),
  );

  it.effect("waits for a health check that starts over, and does not count it as failed", () =>
    onNode(function* (node) {
      const { unit, asked, health } = yield* checked(node);
      yield* health("starting");
      yield* TestClock.adjust("70 seconds");
      assert.strictEqual((yield* sourceOf(node, unit)).deploy?.state, "watching");
      yield* health("healthy");
      yield* TestClock.adjust("6 seconds");
      yield* landed(asked);
    }),
  );

  it.effect("goes back without a backup where they are off", () =>
    onNode(function* (node) {
      const unit = yield* watched(node, false);
      const asked = yield* watching(node, unit, NEW);
      yield* TestClock.adjust("30 seconds");
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("2 seconds");
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* ended(asked.operationId)).state, "failed");
      assert.strictEqual((yield* sourceOf(node, unit)).current?.image, OTHER);
      assert.deepStrictEqual(yield* TestAccess.select`SELECT id FROM backup`, []);
    }),
  );

  it.effect("only who may back up a volume can have its server's deploys do so", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const extra = yield* volumeIn(node, node.project.id, "extra");
      const role = yield* node.send.post(
        `/api/orgs/${node.project.organisationId}/roles`,
        node.cookie,
        { name: "Editor", permissions: ["settings.read", "settings.write", "volumes.manage"] },
      );
      const { id } = yield* as(Access.Role)(role.json);
      yield* inviteBob(node.send, node.cookie, `project:${node.project.id}`, id);
      const cookie = yield* signIn(node.send, "bob");
      const mount = { volumeId: extra.id, target: "/extra" };
      const attach = Effect.fn("attach")(function* (readOnly: boolean) {
        const { revision, config } = yield* unitOf(node, unit);
        const mounts = [...(config?.mounts ?? []), { ...mount, readOnly }];
        return yield* node.send.patch(`/api/units/${unit}`, cookie, { revision, mounts });
      });
      assert.strictEqual((yield* attach(false)).status, 403);
      const change = Effect.fn("change")(function* (backups: boolean) {
        const { revision } = yield* unitOf(node, unit);
        const rollback = { watchSeconds: 60, backups };
        return yield* node.send.patch(`/api/units/${unit}`, cookie, { revision, rollback });
      });
      assert.strictEqual((yield* change(false)).status, 200);
      assert.strictEqual((yield* change(true)).status, 403);
      const allowed = yield* attach(true);
      assert.isBelow(allowed.status, 300, yield* jsonText(allowed.json));
    }),
  );

  it.effect("leaves a failed image in place where the deploy asks for it", () =>
    onNode(function* (node) {
      const unit = yield* watched(node);
      const asked = yield* watching(node, unit, { ...NEW, rollback: false });
      yield* TestClock.adjust("30 seconds");
      yield* TestLifecycle.exits(yield* TestLifecycle.containerOf(unit), { exitCode: 1 });
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual((yield* ended(asked.operationId)).state, "failed");
      const { current, previous } = yield* sourceOf(node, unit);
      assert.deepStrictEqual([current?.image, previous?.image], [NEXT, OTHER]);
    }),
  );
});
