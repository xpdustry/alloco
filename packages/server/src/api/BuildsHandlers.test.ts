import { Access, Builds as Wire, Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BuildKit } from "#builds/BuildKit.ts";
import * as Builds from "#builds/Builds.ts";
import { FakeBuildKitControl } from "#builds/FakeBuildKit.ts";
import { built, REPOSITORY } from "#builds/TestBuilds.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Conflict } from "#store/StoreErrors.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestSystem from "#system/TestSystem.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";
import * as UnitChanges from "#units/UnitChanges.ts";

import * as Router from "./Router.ts";
import {
  answersProblem,
  as,
  bodyAs,
  harnessOf,
  inviteBob,
  refused,
  ROUTER_OPTIONS,
  seed,
  signIn,
  withSeed,
} from "./TestHttp.ts";

const decodeBuild = as(Wire.Build);
const decodeAccepted = as(Wire.BuildAccepted);

const SOURCE = { repository: REPOSITORY, ref: "main" };

/**
 * The node's `Builds`, except that a create runs as a node with BuildKit would answer it:
 * ref `busy` finds another build running, any other starts an operation.
 */
const runner = (accepted: Wire.BuildAccepted) =>
  Layer.effect(
    Builds.Builds,
    Effect.gen(function* () {
      const node = yield* Builds.Builds;
      const create: Builds.Builds["Service"]["create"] = Effect.fn("TestRunner.create")(
        function* (principal, project, source) {
          if (source.ref === "busy")
            return yield* Conflict.make({
              code: "build_busy",
              detail: "Another build is running on this node. Try again once it finishes.",
            });
          yield* node.list(principal, project, { limit: 1 });
          return accepted;
        },
      );
      return Builds.Builds.of({ ...node, create });
    }),
  ).pipe(Layer.provide(Builds.layer));

layer(TestStore.platform, { buildPerTest: true })("build routes", (it) => {
  it.effect(
    "lists, reads, logs and cancels a project's builds, replaying a keyed cancel",
    withSeed(function* ({ send, cookie, project }) {
      const running = yield* built(project.id);
      const done = yield* built(project.id, "succeeded", 1);

      const listed = yield* send
        .get(`/v1/projects/${project.id}/builds`, cookie)
        .pipe(bodyAs(Wire.BuildList));
      assert.deepStrictEqual(
        Arr.map(listed.builds, (build) => [build.id, build.state, build.imageAvailable]),
        [
          [done, "succeeded", true],
          [running, "running", false],
        ],
      );
      const read = yield* send.get(`/v1/builds/${done}`, cookie).pipe(bodyAs(Wire.BuildSnapshot));
      assert.deepInclude(read.build, {
        projectId: project.id,
        repository: REPOSITORY,
        ref: "main",
        commit: "a".repeat(40),
        imageBytes: 1024,
      });
      const log = yield* send
        .get(`/v1/builds/${done}/log?after=3`, cookie)
        .pipe(bodyAs(Wire.BuildLog));
      assert.deepStrictEqual(log, {
        entries: [],
        next: 3,
        done: true,
        epoch: "journal",
        reset: false,
      });
      const live = yield* send.get(`/v1/builds/${running}/log`, cookie).pipe(bodyAs(Wire.BuildLog));
      assert.deepStrictEqual(live, {
        entries: [],
        next: 0,
        done: false,
        epoch: "journal",
        reset: false,
      });
      const restarted = yield* send
        .get(`/v1/builds/${done}/log?after=3&epoch=live-gone`, cookie)
        .pipe(bodyAs(Wire.BuildLog));
      assert.deepInclude(restarted, { next: 0, epoch: "journal", reset: true });
      yield* answersProblem(send.get(`/v1/builds/${done}/log?after=-1`, cookie), 400);

      const cancel = (id: Ids.BuildId) => send.post(`/v1/builds/${id}/cancel`, cookie);
      const cancelled = yield* cancel(running);
      assert.strictEqual(cancelled.status, 200);
      const first = yield* decodeBuild(cancelled.json);
      assert.strictEqual(first.id, running);
      const repeated = yield* cancel(running);
      assert.strictEqual(repeated.status, 200);
      const again = yield* decodeBuild(repeated.json);
      assert.strictEqual(again.id, running);
      const finished = yield* send.post(`/v1/builds/${done}/cancel`, cookie);
      assert.strictEqual(finished.status, 200);
      const ended = yield* decodeBuild(finished.json);
      assert.deepInclude(ended, { id: done, state: "succeeded" });
      yield* answersProblem(send.get(`/v1/projects/${project.id}/builds?limit=201`, cookie), 400);
      yield* answersProblem(send.get(`/v1/projects/${project.id}/builds?limit=0`, cookie), 400);
    }),
  );

  it.effect(
    "lists only the builds a server can run when asked, however many failed since",
    withSeed(function* ({ send, cookie, project }) {
      const old = yield* built(project.id, "succeeded", 1);
      const pruned = yield* built(project.id, "succeeded", 2);
      const kept = yield* built(project.id, "succeeded", 3);
      yield* (yield* CommitCoordinator).commit(
        WriteSql.use((sql) =>
          Effect.as(sql`UPDATE build SET image_removed_at = 9 WHERE id = ${pruned}`, {
            result: undefined,
          }),
        ),
      );
      yield* Effect.forEach(Arr.range(10, 69), (at) => built(project.id, undefined, at), {
        concurrency: 1,
      });
      const list = (query: string) =>
        send.get(`/v1/projects/${project.id}/builds?${query}`, cookie).pipe(bodyAs(Wire.BuildList));
      const ids = (page: Wire.BuildList) => [
        Arr.map(page.builds, (build) => build.id),
        page.nextBefore,
      ];
      assert.deepStrictEqual(ids(yield* list("deployable=true")), [[kept, old], null]);
      assert.deepStrictEqual(ids(yield* list("deployable=true&limit=1")), [[kept], kept]);
      assert.deepStrictEqual(ids(yield* list(`deployable=true&limit=1&before=${kept}`)), [
        [old],
        null,
      ]);
      const everything = yield* list("deployable=false&limit=200");
      assert.strictEqual(everything.builds.length, 63);
    }),
  );

  it.effect(
    "checks a build's source, then refuses it on a node without BuildKit",
    withSeed(function* ({ send, cookie, project }, { org }) {
      const create = (json: object) => send.post(`/v1/projects/${project.id}/builds`, cookie, json);

      yield* (yield* FakeBuildKitControl).setProbe({
        usable: false,
        detail: "No BuildKit in this test.",
      });
      yield* (yield* BuildKit).probe;
      const disabled = yield* refused(create(SOURCE), 409);
      assert.strictEqual(disabled.code, "builds_disabled");
      const internal = yield* refused(
        create({ repository: "https://10.0.0.1/acme/app", ref: "main" }),
        422,
      );
      assert.strictEqual(internal.code, "invalid_build_source");
      const stranger = yield* refused(
        create({ ...SOURCE, integrationId: `int_${"0".repeat(26)}` }),
        422,
      );
      assert.strictEqual(stranger.code, "invalid_build_source");
      yield* answersProblem(create({ repository: "http://github.com/acme/app", ref: "main" }), 400);
      yield* answersProblem(create({ ...SOURCE, context: "../up" }), 400);
      yield* answersProblem(create({ ...SOURCE, dockerfile: "x\n/../../../../etc/passwd" }), 400);

      yield* inviteBob(send, cookie, Access.orgScope(org));
      const bob = yield* signIn(send, "bob");
      yield* answersProblem(send.post(`/v1/projects/${project.id}/builds`, bob, SOURCE), 403);
    }),
  );

  describe("on a node that runs builds", () => {
    it.effect("accepts a create as an operation, or answers busy", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const operationId = yield* Ids.make("op");
          const buildId = yield* Ids.make("bld");
          const { send } = yield* harnessOf(
            Router.layer(ROUTER_OPTIONS).pipe(
              Layer.provide(
                UnitChanges.layer({ workerImage: "alloco/alloco:1" }).pipe(
                  Layer.provideMerge(runner({ operationId, buildId })),
                ),
              ),
            ),
            TestSystem.layer(),
          );
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const create = (ref: string) =>
            send.post(`/v1/projects/${project.id}/builds`, cookie, { ...SOURCE, ref });

          const accepted = yield* create("main");
          assert.strictEqual(accepted.status, 202);
          const started = yield* decodeAccepted(accepted.json);
          assert.deepStrictEqual(started, { operationId, buildId });
          const busy = yield* refused(create("busy"), 409);
          assert.strictEqual(busy.code, "build_busy");
        }),
      ),
    );
  });
});
