import { Access, type Catalog, Gateway, Ids, Sources } from "@alloco/contract";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import type * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import {
  as,
  harnessOf,
  inviteBob,
  jsonText,
  ROUTER_OPTIONS,
  signIn,
} from "@alloco/server/api/TestHttp.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import * as FakeBuildKit from "@alloco/server/builds/FakeBuildKit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import * as ImageCollector from "@alloco/server/units/ImageCollector.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  booted,
  created,
  decodeAccepted,
  done,
  edited,
  ended,
  game,
  type Node,
  powered,
  setUp,
  unitOf,
} from "#TestNode.ts";

const SOURCE = { repository: "https://github.com/acme/app", ref: "main" };
const OTHER = "registry.example/web:1";
const NEXT = "registry.example/web:2";
const USER = { uid: 10_001, gid: 10_001 };

const buildOnce = Effect.fn("buildOnce")(function* (node: Node, source: object = SOURCE) {
  const sent = yield* node.send(`/v1/projects/${node.project.id}/builds`, {
    method: "POST",
    cookie: node.cookie,
    json: source,
  });
  const text = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, text);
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
  node.send(`/v1/units/${unit}/actions/deploy`, { method: "POST", cookie: node.cookie, json });

const deploy = Effect.fn("deploy")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
  json: object = {},
) {
  // The clock stands still in a test, and deploys are told apart by when they were asked for.
  yield* TestClock.adjust("1 millis");
  const sent = yield* ask(node, unit, json);
  const text = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, text);
  return yield* as(Sources.DeployResult)(sent.json);
});

const sourceOf = Effect.fn("sourceOf")(function* (
  node: Pick<Node, "send" | "cookie">,
  unit: Ids.UnitId,
) {
  const sent = yield* node.send(`/v1/units/${unit}/source`, { cookie: node.cookie });
  const text = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, text);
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

const deployIs = (node: Node, unit: Ids.UnitId, state: Sources.DeployState) =>
  sourceOf(node, unit).pipe(
    Effect.tap(() => TestClock.adjust("500 millis")),
    Effect.tap(() => TestClock.withLive(Effect.sleep("10 millis"))),
    Effect.repeat({ until: (seen) => seen.deploy?.state === state, times: 300 }),
    Effect.tap((seen) => Effect.sync(() => assert.strictEqual(seen.deploy?.state, state))),
  );

/** Holds the server's lock as other work on it does. */
const heldByAnother = Effect.fn("heldByAnother")(function* (unit: Ids.UnitId) {
  const [holder] = yield* TestAccess.select`SELECT id FROM operation LIMIT 1`;
  yield* TestStore.write(
    WriteSql.use(
      (sql) => sql`
        INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
        VALUES (${`unit:${unit}`}, ${String(holder?.[0])}, 0)
      `,
    ),
  );
  return {
    letGo: TestStore.write(
      WriteSql.use((sql) => sql`DELETE FROM operation_lock WHERE acquired_at = 0`),
    ),
  };
});

const cancel = (node: Node, { operationId }: Sources.DeployResult) =>
  node.send(`/v1/operations/${operationId}/cancel`, { method: "POST", cookie: node.cookie });

const commitOf = ({ buildId }: Sources.DeployResult) =>
  buildId === null ? assert.fail("the deploy builds") : FakeBuildKit.fakeCommit(buildId);

layer(TestStore.platform, { buildPerTest: true })("labs/node/Deploys", (it) => {
  it.effect("leaves the current run alone when a blocked volume prevents a deploy restart", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const buildId = yield* buildOnce(node);
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { buildId, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
          start: true,
        });
        yield* TestStore.write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE volume SET interrupted_write = '{"operation":null}' WHERE id = ${node.volume.id}`,
          ),
        );
        const asked = yield* deploy(node, unit.id);
        const outcome = yield* ended(asked.operationId);
        assert.include(outcome.error ?? "", "incomplete files");
        const after = yield* unitOf(node, unit.id);
        assert.strictEqual(after.observedState, "running");
        assert.strictEqual(after.runtime.runId, unit.runtime.runId);
      }),
    ),
  );

  it.effect.each(["app", "game"] as const)(
    "builds the followed branch and restarts an existing %s on it, then goes back one step",
    (kind) =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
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
      ),
  );

  it.effect("a failed build leaves the server alone and shows why", () => {
    const state = { broken: true };
    return booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
      }),
      { onHelper: breaking(() => state.broken) },
    );
  });

  it.effect(
    "keeps the server free during a build, and changes only the image of an edited one",
    () =>
      Effect.gen(function* () {
        const { onHelper, started, go } = yield* holding;
        yield* booted(
          Effect.gen(function* () {
            const node = yield* setUp();
            const unit = yield* built(node);
            const asked = yield* deploy(node, unit.id);
            yield* started;
            assert.strictEqual((yield* sourceOf(node, unit.id)).deploy?.state, "building");
            yield* powered(node, unit.id, "restart");
            yield* edited(node, unit.id, {
              name: "renamed",
              process: { cmd: ["serve", "--fast"], user: { ...USER, gid: 10_002 } },
            });
            yield* go;
            yield* landed(asked);
            const now = yield* unitOf(node, unit.id);
            assert.strictEqual(now.name, "renamed");
            assert.strictEqual(processOf(now)?.buildId, asked.buildId);
            assert.deepStrictEqual(processOf(now)?.cmd, ["serve", "--fast"]);
            assert.strictEqual(Number(processOf(now)?.user?.gid), 10_002);
          }),
          { onHelper },
        );
      }),
  );

  it.effect("waits for the build before it, and only the newest waiting deploy is built", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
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
        }),
        { onHelper },
      );
    }),
  );

  it.effect("a build that ends after an undo does not land over it", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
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
        }),
        { onHelper },
      );
    }),
  );

  it.effect("deploys another tag of a registry image, and undoes", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
        const git = yield* ask(node, unit.id, { source: { kind: "git", ...SOURCE } });
        assert.strictEqual(git.status, 422);
      }),
    ),
  );

  it.effect("an undo skips the images that never became ready", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
    ),
  );

  it.effect("an undo skips an image that crashed at boot, also without a readiness check", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(OTHER);
        yield* control.addImage(NEXT);
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: OTHER, user: USER, cmd: ["serve"] },
          start: true,
        });
        yield* land(node, unit.id, { source: { kind: "image", image: NEXT } });
        const crashing = yield* TestLifecycle.started(unit.id);
        yield* control.exit(crashing, { exitCode: 1 });
        yield* TestLifecycle.unitIs(unit.id, ({ state }) => state !== "running");
        yield* control.addImage("registry.example/web:3");
        yield* land(node, unit.id, { source: { kind: "image", image: "registry.example/web:3" } });
        assert.strictEqual((yield* sourceOf(node, unit.id)).previous?.image, OTHER);
      }),
    ),
  );

  it.effect("an older deploy gives way to a newer one of the image the server already had", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(OTHER);
        yield* control.addImage(NEXT);
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: OTHER, user: USER, cmd: ["serve"] },
          start: true,
        });
        const holder = yield* heldByAnother(unit.id);
        const older = yield* deploy(node, unit.id, { source: { kind: "image", image: NEXT } });
        yield* deployIs(node, unit.id, "deploying");
        const newer = yield* deploy(node, unit.id, { source: { kind: "image", image: OTHER } });
        yield* TestStore.write(
          WriteSql.use((sql) => sql`UPDATE unit_source SET deploy_id = ${newer.operationId}`),
        );
        yield* holder.letGo;
        yield* TestClock.adjust("1 second");
        assert.strictEqual((yield* ended(older.operationId)).state, "cancelled");
        yield* landed(newer);
        assert.strictEqual((yield* sourceOf(node, unit.id)).current?.image, OTHER);
      }),
    ),
  );

  it.effect("a cancelled deploy stops its build and leaves the server alone", () =>
    Effect.gen(function* () {
      const { onHelper, started } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const asked = yield* deploy(node, unit.id);
          yield* started;
          const sent = yield* cancel(node, asked);
          const text = yield* jsonText(sent.json);
          assert.strictEqual(sent.status, 200, text);
          yield* TestClock.adjust("1 second");
          const outcome = yield* ended(asked.operationId);
          assert.strictEqual(outcome.state, "cancelled");
          const shown = yield* sourceOf(node, unit.id);
          assert.strictEqual(shown.deploy?.state, "cancelled");
          assert.strictEqual((yield* unitOf(node, unit.id)).revision, unit.revision);
        }),
        { onHelper },
      );
    }),
  );

  it.effect(
    "lets other builds run while a deploy waits for its server, and can be cancelled then",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const holder = yield* heldByAnother(unit.id);
          const asked = yield* deploy(node, unit.id);
          yield* deployIs(node, unit.id, "deploying");
          yield* buildOnce(node);

          const sent = yield* cancel(node, asked);
          assert.strictEqual(sent.status, 200);
          yield* TestClock.adjust("1 second");
          yield* ended(asked.operationId);
          const shown = yield* sourceOf(node, unit.id);
          assert.strictEqual(shown.deploy?.state, "cancelled");
          assert.isNull(shown.previous);
          yield* holder.letGo;
        }),
      ),
  );

  it.effect("ends the deploy of a server that is deleted during its build", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const asked = yield* deploy(node, unit.id);
          yield* started;
          const sent = yield* node.send(`/v1/units/${unit.id}`, {
            method: "DELETE",
            cookie: node.cookie,
          });
          const text = yield* jsonText(sent.json);
          assert.strictEqual(sent.status, 202, text);
          const { operationId } = yield* decodeAccepted(sent.json);
          yield* done(operationId);
          yield* go;
          assert.strictEqual((yield* ended(asked.operationId)).state, "failed");
          const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
          assert.deepStrictEqual(locks, []);
        }),
        { onHelper },
      );
    }),
  );

  it.effect("runs as the user of the new image when the server has none of its own", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(OTHER, { user: "1000" });
        yield* control.addImage(NEXT, { user: "2000" });
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: OTHER, cmd: ["serve"] },
          start: true,
        });
        assert.strictEqual(Number(processOf(unit)?.runsAs.uid), 1000);
        yield* land(node, unit.id, { source: { kind: "image", image: NEXT } });
        const moved = yield* unitOf(node, unit.id);
        const now = processOf(moved);
        assert.isNull(now?.user);
        assert.strictEqual(Number(now?.runsAs.uid), 2000);
      }),
    ),
  );

  it.effect("keeps the Git access of a private repository from one deploy to the next", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const made = yield* node.send(`/v1/orgs/${node.project.organisationId}/integrations`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            name: "Acme on GitHub",
            kind: "git",
            address: "https://github.com/acme",
            credential: "hush",
          },
        });
        const text = yield* jsonText(made.json);
        assert.isBelow(made.status, 300, text);
        const integration = yield* as(Gateway.Integration)(made.json);
        const buildId = yield* buildOnce(node, { ...SOURCE, integrationId: integration.id });
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { buildId, user: USER },
          start: false,
        });
        const asked = yield* land(node, unit.id);
        const rows =
          yield* TestAccess.select`SELECT integration_id FROM build WHERE id = ${asked.buildId}`;
        assert.deepStrictEqual(rows, [[integration.id]]);
      }),
    ),
  );

  it.effect(
    "follows its branch through builds of a commit, unless a deploy asks for the commit",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const ref = "c".repeat(40);
          const byCi = yield* buildOnce(node, { ...SOURCE, ref });
          yield* edited(node, unit.id, { process: { buildId: byCi } });
          assert.deepInclude((yield* sourceOf(node, unit.id)).source, { ref: "main" });
          const elsewhere = yield* buildOnce(node, {
            ...SOURCE,
            ref,
            dockerfile: "web.Dockerfile",
          });
          yield* edited(node, unit.id, { process: { buildId: elsewhere } });
          assert.deepInclude((yield* sourceOf(node, unit.id)).source, {
            ref,
            dockerfile: "web.Dockerfile",
          });
          yield* edited(node, unit.id, { process: { buildId: yield* buildOnce(node) } });
          const pinned = yield* deploy(node, unit.id, { source: { kind: "git", ...SOURCE, ref } });
          yield* landed(pinned);
          assert.deepInclude((yield* sourceOf(node, unit.id)).source, { ref });
        }),
      ),
  );

  it.effect("keeps build arguments, secrets included, from one deploy to the next", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const args = { MODE: { value: "fast" }, TOKEN: { value: "hush", secret: true } };
        const buildId = yield* buildOnce(node, { ...SOURCE, args });
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { buildId, user: USER },
          start: false,
        });
        const asked = yield* deploy(node, unit.id);
        yield* landed(asked);
        const rows =
          yield* TestAccess.select`SELECT name, value, secret_version_id IS NOT NULL FROM build_arg
            WHERE build_id = ${asked.buildId} ORDER BY name`;
        assert.deepStrictEqual(rows, [
          ["MODE", "fast", 0],
          ["TOKEN", null, 1],
        ]);
        assert.strictEqual((yield* unitOf(node, unit.id)).observedState, "stopped");
      }),
    ),
  );

  it.effect("keeps the image an undo goes back to from both image cleanups", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
          yield* control.setImageSize(OTHER, 1024);
          return (yield* collector.collect).reclaimableBytes;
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
    ),
  );

  it.effect("lets an operator deploy, cancel and undo, and only an editor change the source", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        yield* inviteBob(
          node.send,
          node.cookie,
          Access.unitScope(unit.id),
          Access.OPERATOR_ROLE_ID,
        );
        const bob = { send: node.send, cookie: yield* signIn(node.send, "bob") };
        const latest = yield* deploy(bob, unit.id);
        yield* landed(latest);
        yield* land(bob, unit.id, { undo: true });
        const source = { kind: "git", ...SOURCE, ref: "next" };
        assert.strictEqual((yield* ask(bob, unit.id, { source })).status, 403);
        const [row] =
          yield* TestAccess.select`SELECT actor FROM build WHERE id = ${latest.buildId}`;
        const [person] = yield* TestAccess.select`SELECT id FROM person WHERE username = 'bob'`;
        assert.strictEqual(row?.[0], `person:${String(person?.[0])}`);
      }),
    ),
  );

  it.effect("starts a crashed server on the image that fixes it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        const control = yield* FakeEngine.FakeEngineControl;
        const crashed = yield* TestLifecycle.containerOf(unit.id);
        yield* control.exit(crashed, { exitCode: 1 });
        yield* TestLifecycle.unitIs(unit.id, ({ state }) => state !== "running");
        yield* land(node, unit.id);
        yield* TestLifecycle.started(unit.id);
        assert.strictEqual((yield* unitOf(node, unit.id)).observedState, "running");
        const image = yield* running;
        assert.strictEqual(image, (yield* sourceOf(node, unit.id)).current?.imageDigest);
      }),
    ),
  );

  it.effect("shows the source only to who may read the configuration", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        const role = yield* node.send(`/v1/orgs/${node.project.organisationId}/roles`, {
          method: "POST",
          cookie: node.cookie,
          json: { name: "Watcher", permissions: [] },
        });
        const text = yield* jsonText(role.json);
        assert.isBelow(role.status, 300, text);
        const { id } = yield* as(Access.Role)(role.json);
        yield* inviteBob(node.send, node.cookie, Access.unitScope(unit.id), id);
        const cookie = yield* signIn(node.send, "bob");
        const seen = yield* node.send(`/v1/units/${unit.id}`, { cookie });
        assert.strictEqual(seen.status, 200);
        const sent = yield* node.send(`/v1/units/${unit.id}/source`, { cookie });
        assert.strictEqual(sent.status, 403);
      }),
    ),
  );

  it.effect("refuses to deploy a custom server where only recipes are allowed", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        const org = `/v1/orgs/${node.project.organisationId}`;
        const read = yield* node.send(org, { cookie: node.cookie });
        const { organisation } = yield* as(Access.OrganisationSnapshot)(read.json);
        const set = yield* node.send(`${org}/recipe-policy`, {
          method: "PUT",
          cookie: node.cookie,
          json: { recipesOnly: true, allowedRecipeIds: null, revision: organisation.revision },
        });
        assert.strictEqual(set.status, 200);
        const sent = yield* ask(node, unit.id);
        assert.strictEqual(sent.status, 409);
        const text = yield* jsonText(sent.json);
        assert.include(text, "recipe_not_allowed");
      }),
    ),
  );

  it.effect("refuses to deploy a server that runs a recipe", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* created(node, game(node));
        assert.strictEqual((yield* sourceOf(node, unit.id)).source?.kind, "recipe");
        const sent = yield* ask(node, unit.id);
        assert.strictEqual(sent.status, 422);
        const text = yield* jsonText(sent.json);
        assert.include(text, "runs a recipe");
      }),
    ),
  );

  it.effect("does not put the old source back when it was changed during the build", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          yield* (yield* FakeEngine.FakeEngineControl).addImage(OTHER);
          const asked = yield* deploy(node, unit.id);
          yield* started;
          yield* edited(node, unit.id, { process: { image: OTHER } });
          yield* go;
          const late = yield* ended(asked.operationId);
          assert.strictEqual(late.state, "cancelled");
          assert.include(late.error ?? "", "source changed");
          const now = yield* sourceOf(node, unit.id);
          assert.strictEqual(now.current?.image, OTHER);
          const after = yield* unitOf(node, unit.id);
          assert.strictEqual(processOf(after)?.image, OTHER);
        }),
        { onHelper },
      );
    }),
  );

  it.effect("an undo to an image that is gone changes nothing, and pulls one it can get", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const engine = yield* Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(OTHER);
        const unit = yield* built(node);
        const first = yield* sourceOf(node, unit.id);
        const digest = first.current?.imageDigest ?? "";
        yield* land(node, unit.id);
        yield* TestLifecycle.started(unit.id);
        const before = yield* unitOf(node, unit.id);
        yield* engine.removeImage(digest);

        const undone = yield* deploy(node, unit.id, { undo: true });
        const refused = yield* ended(undone.operationId);
        assert.strictEqual(refused.state, "failed");
        assert.include(refused.error ?? "", "not on this node");
        const kept = yield* unitOf(node, unit.id);
        assert.strictEqual(kept.runtime.runId, before.runtime.runId);
        assert.strictEqual(kept.revision, before.revision);
        assert.strictEqual((yield* sourceOf(node, unit.id)).previous?.imageDigest, digest);

        yield* edited(node, unit.id, { process: { image: OTHER } });
        yield* powered(node, unit.id, "restart");
        const pulled = (yield* sourceOf(node, unit.id)).current?.imageDigest ?? "";
        yield* edited(node, unit.id, { process: { buildId: yield* buildOnce(node) } });
        yield* control.missingImage(pulled);
        yield* land(node, unit.id, { undo: true });
        yield* TestLifecycle.started(unit.id);
        const seen = yield* running;
        assert.strictEqual(seen, pulled);
      }),
    ),
  );

  it.effect("updates a registry image as any other deploy", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(OTHER, { user: "1000" });
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: OTHER, cmd: ["serve"] },
          start: true,
        });
        const same = yield* land(node, unit.id);
        assert.isNotNull(same.operationId);
        const unmoved = yield* unitOf(node, unit.id);
        assert.strictEqual(unmoved.runtime.runId, unit.runtime.runId, "nothing new, no restart");
        assert.strictEqual(unmoved.revision, unit.revision);
        assert.deepInclude((yield* sourceOf(node, unit.id)).deploy, {
          state: "done",
          upToDate: true,
        });

        const container = yield* TestLifecycle.containerOf(unit.id);
        yield* control.exit(container, { exitCode: 1 });
        yield* TestLifecycle.unitIs(unit.id, ({ state }) => state !== "running");
        const digest = yield* control.publish(OTHER, { user: "2000" });
        const holder = yield* heldByAnother(unit.id);
        const asked = yield* deploy(node, unit.id);
        assert.strictEqual((yield* sourceOf(node, unit.id)).deploy?.operationId, asked.operationId);
        yield* holder.letGo;
        yield* TestClock.adjust("1 second");
        yield* landed(asked);
        yield* TestLifecycle.started(unit.id);
        const now = yield* unitOf(node, unit.id);
        assert.strictEqual(processOf(now)?.imageDigest, `registry.example/web@${digest}`);
        assert.strictEqual(Number(processOf(now)?.runsAs.uid), 2000);
        assert.deepInclude((yield* sourceOf(node, unit.id)).deploy, {
          state: "done",
          upToDate: false,
        });
      }),
    ),
  );

  it.effect("a deploy that is cancelled while it reads the image's user does not land", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const buildId = yield* buildOnce(node);
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { buildId, cmd: ["serve"] },
          start: true,
        });
        const control = yield* FakeEngine.FakeEngineControl;
        const holder = yield* heldByAnother(unit.id);
        const asked = yield* deploy(node, unit.id);
        yield* deployIs(node, unit.id, "deploying");
        const reading = yield* control.pauseNext("inspect image");
        yield* holder.letGo;
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(reading.reached);
        const sent = yield* cancel(node, asked);
        assert.strictEqual(sent.status, 200);
        yield* Deferred.succeed(reading.release, undefined);
        const outcome = yield* ended(asked.operationId);
        assert.strictEqual(outcome.state, "cancelled");
        assert.strictEqual((yield* sourceOf(node, unit.id)).current?.buildId, buildId);
      }),
    ),
  );

  it.effect("deploys the last thing asked for, also when it was asked for before", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const building = yield* deploy(node, unit.id);
          yield* started;
          const to = (ref: string) => ({ source: { kind: "git", ...SOURCE, ref } });
          const first = yield* deploy(node, unit.id, to("a"));
          yield* deploy(node, unit.id, to("b"));
          const last = yield* deploy(node, unit.id, to("a"));
          assert.notStrictEqual(last.operationId, first.operationId);
          yield* go;
          yield* TestClock.adjust("1 second");
          yield* landed(building);
          yield* TestClock.adjust("1 second");
          yield* landed(last);
          assert.deepInclude((yield* sourceOf(node, unit.id)).source, { ref: "a" });
        }),
        { onHelper },
      );
    }),
  );

  it.effect("tells only who may read the source why a deploy failed", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        const role = yield* node.send(`/v1/orgs/${node.project.organisationId}/roles`, {
          method: "POST",
          cookie: node.cookie,
          json: { name: "Watcher", permissions: [] },
        });
        const text = yield* jsonText(role.json);
        assert.isBelow(role.status, 300, text);
        const { id } = yield* as(Access.Role)(role.json);
        yield* inviteBob(node.send, node.cookie, Access.unitScope(unit.id), id);
        const failed = yield* deploy(node, unit.id);
        yield* ended(failed.operationId);
        const errorFor = Effect.fnUntraced(function* (cookie: string) {
          const sent = yield* node.send(`/v1/operations/${failed.operationId}`, { cookie });
          return yield* jsonText(sent.json);
        });
        const own = yield* errorFor(node.cookie);
        assert.include(own, "Dockerfile:3 ERROR");
        const bob = yield* signIn(node.send, "bob");
        const others = yield* errorFor(bob);
        assert.include(others, '"state":"failed"');
        assert.notInclude(others, "Dockerfile:3 ERROR");
      }),
      { onHelper: breaking(() => true) },
    ),
  );

  it.effect("cancels a waiting deploy without cleaning up, and shows the one that builds", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const building = yield* deploy(node, unit.id);
          yield* started;
          const waiting = yield* deploy(node, unit.id);
          yield* deployIs(node, unit.id, "waiting");
          yield* cancel(node, waiting);
          yield* TestClock.adjust("1 second");
          const outcome = yield* ended(waiting.operationId);
          assert.strictEqual(outcome.state, "cancelled");
          const swept = yield* TestAccess.select`
            SELECT attempts FROM operation_step
            WHERE operation_id = ${waiting.operationId} AND tag = 'build.cleanup'
          `;
          assert.deepStrictEqual(swept, [[0]], "cleaning up needs the build slot");
          assert.deepInclude((yield* sourceOf(node, unit.id)).deploy, {
            operationId: building.operationId,
            state: "building",
          });
          yield* go;
          yield* landed(building);
        }),
        { onHelper },
      );
    }),
  );

  it.effect("cancels a deploy that needs attention", () =>
    Effect.gen(function* () {
      const { onHelper, started } = yield* holding;
      const directory = yield* TestStore.dataDir;
      const { node, unit, asked } = yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const bobs = Access.OPERATOR_ROLE_ID;
          yield* inviteBob(node.send, node.cookie, Access.unitScope(unit.id), bobs);
          const asked = yield* deploy(node, unit.id, { source: { kind: "git", ref: "next" } });
          yield* started;
          return { node, unit, asked };
        }),
        { onHelper, directory },
      );
      yield* booted(
        Effect.gen(function* () {
          yield* TestStore.write(
            WriteSql.use((sql) =>
              Effect.andThen(
                sql`UPDATE operation_step SET state = 'needs_attention' WHERE state = 'running'`,
                sql`UPDATE operation SET state = 'needs_attention' WHERE id = ${asked.operationId}`,
              ),
            ),
          );
          const { send } = yield* harnessOf(Assembly.buildRouter(ROUTER_OPTIONS), Layer.empty);
          const again = { ...node, send };
          assert.strictEqual((yield* sourceOf(again, unit.id)).deploy?.state, "needs_attention");
          const bob = { ...again, cookie: yield* signIn(send, "bob") };
          const denied = yield* cancel(bob, asked);
          assert.strictEqual(denied.status, 403);
          const untouched =
            yield* TestAccess.select`SELECT cancel_requested_at FROM build WHERE id = ${asked.buildId}`;
          assert.deepStrictEqual(untouched, [[null]]);
          const sent = yield* cancel(again, asked);
          assert.strictEqual(sent.status, 200);
          assert.strictEqual((yield* sourceOf(again, unit.id)).deploy?.state, "cancelled");
          const locks = yield* TestAccess.select`SELECT resource_key FROM operation_lock`;
          assert.deepStrictEqual(locks, []);
        }),
        { directory },
      );
    }),
  );

  it.effect("shows what runs next to what the next start runs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        const before = yield* sourceOf(node, unit.id);
        assert.isNull(before.running);
        yield* (yield* FakeEngine.FakeEngineControl).addImage(OTHER);
        yield* edited(node, unit.id, { process: { image: OTHER } });
        const now = yield* sourceOf(node, unit.id);
        assert.strictEqual(now.current?.image, OTHER);
        assert.deepInclude(now.running, {
          buildId: before.current?.buildId ?? null,
          commit: before.current?.commit ?? null,
        });
        yield* powered(node, unit.id, "restart");
        assert.isNull((yield* sourceOf(node, unit.id)).running);
      }),
    ),
  );

  it.effect.each([
    ["branch", { ref: "staging" }],
    ["build argument", { args: { MODE: { value: "safe" } } }],
  ] as const)("ends a deploy that was started before another %s landed", ([, change]) =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const changed = yield* deploy(node, unit.id, { source: { kind: "git", ...change } });
          yield* started;
          const latest = yield* deploy(node, unit.id);
          yield* go;
          yield* TestClock.adjust("1 second");
          yield* landed(changed);
          yield* TestClock.adjust("1 second");
          const outcome = yield* ended(latest.operationId);
          assert.strictEqual(outcome.state, "cancelled");
          assert.include(outcome.error ?? "", "source changed");
          const now = yield* sourceOf(node, unit.id);
          assert.strictEqual(now.current?.buildId, changed.buildId);
          assert.strictEqual(now.deploy?.state, "cancelled");
        }),
        { onHelper },
      );
    }),
  );

  it.effect("lands a change of one part of the source next to a change of another", () =>
    Effect.gen(function* () {
      const { onHelper, started, go } = yield* holding;
      yield* booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const unit = yield* built(node);
          const to = (source: object) => ({ source: { kind: "git", ...source } });
          const first = yield* deploy(node, unit.id, to({ ref: "staging" }));
          yield* started;
          const second = yield* deploy(node, unit.id, to({ ...SOURCE, ref: "next" }));
          yield* go;
          yield* TestClock.adjust("1 second");
          yield* landed(first);
          yield* TestClock.adjust("1 second");
          yield* landed(second);
          assert.deepInclude((yield* sourceOf(node, unit.id)).source, { ref: "next" });
        }),
        { onHelper },
      );
    }),
  );

  it.effect("an update and an undo do not land over a newer choice of image", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        for (const image of [OTHER, NEXT, `${NEXT}-alpine`]) yield* control.addImage(image);
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: OTHER, user: USER, cmd: ["serve"] },
          start: false,
        });
        for (const [image, late] of [
          [NEXT, {}],
          [`${NEXT}-alpine`, { undo: true }],
        ] as const) {
          const holder = yield* heldByAnother(unit.id);
          const chosen = yield* deploy(node, unit.id, { source: { kind: "image", image } });
          yield* deployIs(node, unit.id, "deploying");
          const pulling = yield* control.pauseNext("inspect image");
          const replaced = yield* deploy(node, unit.id, late);
          yield* Deferred.await(pulling.reached);
          yield* holder.letGo;
          yield* TestClock.adjust("1 second");
          yield* landed(chosen);
          yield* Deferred.succeed(pulling.release, undefined);
          yield* TestClock.adjust("1 second");
          assert.strictEqual((yield* ended(replaced.operationId)).state, "cancelled");
          assert.strictEqual((yield* sourceOf(node, unit.id)).current?.image, image);
        }
      }),
    ),
  );

  it.effect("shows the build of a deploy, but no other, to who reads only that server", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* built(node);
        const other = yield* buildOnce(node);
        yield* inviteBob(node.send, node.cookie, Access.unitScope(unit.id), Access.VIEWER_ROLE_ID);
        const cookie = yield* signIn(node.send, "bob");
        const { buildId } = yield* land(node, unit.id);
        const statusOf = (path: string) =>
          Effect.map(node.send(`/v1/builds/${path}`, { cookie }), ({ status }) => status);
        const paths = [`${buildId}`, `${buildId}/log`, other, `${other}/log`];
        const seen = yield* Effect.forEach(paths, statusOf, { concurrency: 1 });
        assert.deepStrictEqual(seen.slice(0, 2), [200, 200]);
        assert.isTrue(seen.slice(2).every((status) => status === 403 || status === 404));
      }),
    ),
  );

  it.effect("goes on waiting for a stopped dependency, then starts on the new version", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const process = { buildId: yield* buildOnce(node), user: USER, cmd: ["serve"] };
        const first = yield* created(node, { name: "db", kind: "app", process });
        const unit = yield* created(node, {
          name: "web",
          kind: "app",
          process,
          startsAfter: [first.id],
        });
        yield* node.send(`/v1/units/${unit.id}/actions/start`, {
          method: "POST",
          cookie: node.cookie,
        });
        yield* TestLifecycle.unitIs(unit.id, ({ state }) => state === "waiting");
        const { buildId } = yield* land(node, unit.id);
        assert.strictEqual((yield* unitOf(node, unit.id)).observedState, "waiting");
        assert.isNull((yield* unitOf(node, unit.id)).runtime.runId);
        yield* powered(node, first.id, "start");
        yield* TestLifecycle.started(unit.id);
        const after = yield* unitOf(node, unit.id);
        assert.strictEqual(processOf(after)?.buildId, buildId);
        const image = yield* running;
        assert.strictEqual(image, (yield* sourceOf(node, unit.id)).current?.imageDigest);
      }),
    ),
  );
});
