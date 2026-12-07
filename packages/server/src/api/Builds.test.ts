import { Access, Builds as Wire, Ids } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { ApprovalRequired } from "#access/Errors.ts";
import { BuildKit } from "#builds/BuildKit.ts";
import * as Builds from "#builds/Builds.ts";
import { FakeBuildKitControl } from "#builds/FakeBuildKit.ts";
import { built, REPOSITORY } from "#builds/TestBuilds.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as UnitChanges from "#lifecycle/UnitChanges.ts";
import { Conflict } from "#store/Errors.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestSystem from "#system/TestSystem.ts";

import * as Router from "./Router.ts";
import {
  answersProblem,
  as,
  harness,
  harnessOf,
  inviteBob,
  Pending,
  refused,
  ROUTER_OPTIONS,
  seed,
  signIn,
} from "./TestHttp.ts";

const decodeList = as(Wire.BuildList);
const decodeSnapshot = as(Wire.BuildSnapshot);
const decodeBuild = as(Wire.Build);
const decodeLog = as(Wire.BuildLog);
const decodeAccepted = as(Wire.BuildAccepted);

const SOURCE = { repository: REPOSITORY, ref: "main" };
const ASKED = Ids.RequestId.make(`req_${"0".repeat(26)}`);

/**
 * The node's `Builds`, except that a create runs as a node with BuildKit would answer it:
 * ref `busy` finds another build running, ref `ask` files an approval, any other starts an
 * operation. Every approval a create carried is kept.
 */
const runner = (
  approvals: Ref.Ref<ReadonlyArray<string | undefined>>,
  accepted: Wire.BuildAccepted,
) =>
  Layer.effect(
    Builds.Builds,
    Effect.gen(function* () {
      const node = yield* Builds.Builds;
      const create: Builds.Builds["Service"]["create"] = Effect.fn("TestRunner.create")(
        function* (principal, project, source, options) {
          yield* Ref.update(approvals, Arr.append(options?.approval));
          if (source.ref === "busy")
            return yield* Conflict.make({
              code: "build_busy",
              detail: "Another build is running on this node. Try again once it finishes.",
            });
          if (source.ref === "ask") return yield* ApprovalRequired.make({ requestId: ASKED });
          yield* node.list(principal, project);
          return accepted;
        },
      );
      return Builds.Builds.of({ ...node, create });
    }),
  ).pipe(Layer.provide(Builds.layer));

layer(TestStore.platform, { buildPerTest: true })("build routes", (it) => {
  it.effect("lists, reads, logs and cancels a project's builds, replaying a keyed cancel", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const { project } = yield* seed(send, cookie, org);
        const running = yield* built(project.id);
        const done = yield* built(project.id, "succeeded");

        const listed = yield* send(`/v1/projects/${project.id}/builds`, { cookie }).pipe(
          Effect.flatMap((sent) => decodeList(sent.json)),
        );
        assert.deepStrictEqual(
          Arr.map(listed.builds, (build) => [build.id, build.state, build.imageAvailable]),
          [
            [done, "succeeded", true],
            [running, "running", false],
          ],
        );
        const read = yield* send(`/v1/builds/${done}`, { cookie }).pipe(
          Effect.flatMap((sent) => decodeSnapshot(sent.json)),
        );
        assert.deepInclude(read.build, {
          projectId: project.id,
          repository: REPOSITORY,
          ref: "main",
          commit: "a".repeat(40),
          imageBytes: 1024,
        });
        const log = yield* send(`/v1/builds/${done}/log?after=3`, { cookie }).pipe(
          Effect.flatMap((sent) => decodeLog(sent.json)),
        );
        assert.deepStrictEqual(log, {
          entries: [],
          next: 3,
          done: true,
          epoch: "journal",
          reset: false,
        });
        const live = yield* send(`/v1/builds/${running}/log`, { cookie }).pipe(
          Effect.flatMap((sent) => decodeLog(sent.json)),
        );
        assert.deepStrictEqual(live, {
          entries: [],
          next: 0,
          done: false,
          epoch: "journal",
          reset: false,
        });
        const restarted = yield* send(`/v1/builds/${done}/log?after=3&epoch=live-gone`, {
          cookie,
        }).pipe(Effect.flatMap((sent) => decodeLog(sent.json)));
        assert.deepInclude(restarted, { next: 0, epoch: "journal", reset: true });
        yield* answersProblem(send(`/v1/builds/${done}/log?after=-1`, { cookie }), 400);

        const cancel = (id: Ids.BuildId) =>
          send(`/v1/builds/${id}/cancel`, { method: "POST", cookie });
        const cancelled = yield* cancel(running);
        assert.strictEqual(cancelled.status, 200);
        const first = yield* decodeBuild(cancelled.json);
        assert.strictEqual(first.id, running);
        const repeated = yield* cancel(running);
        assert.strictEqual(repeated.status, 200);
        const again = yield* decodeBuild(repeated.json);
        assert.strictEqual(again.id, running);
        const finished = yield* send(`/v1/builds/${done}/cancel`, { method: "POST", cookie });
        assert.strictEqual(finished.status, 200);
        const ended = yield* decodeBuild(finished.json);
        assert.deepInclude(ended, { id: done, state: "succeeded" });
      }),
    ),
  );

  it.effect("checks a build's source, then refuses it on a node without BuildKit", () =>
    TestLifecycle.world(({ org }) =>
      Effect.gen(function* () {
        const { send } = yield* harness;
        const cookie = yield* signIn(send);
        const { project } = yield* seed(send, cookie, org);
        const create = (json: object) =>
          send(`/v1/projects/${project.id}/builds`, { method: "POST", cookie, json });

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
        yield* answersProblem(
          create({ repository: "http://github.com/acme/app", ref: "main" }),
          400,
        );
        yield* answersProblem(create({ ...SOURCE, context: "../up" }), 400);
        yield* answersProblem(create({ ...SOURCE, dockerfile: "x\n/../../../../etc/passwd" }), 400);

        yield* inviteBob(send, cookie, Access.orgScope(org));
        const bob = yield* signIn(send, "bob");
        yield* answersProblem(
          send(`/v1/projects/${project.id}/builds`, { method: "POST", cookie: bob, json: SOURCE }),
          403,
        );
      }),
    ),
  );

  describe("on a node that runs builds", () => {
    it.effect("accepts a create as an operation, or answers busy or the approval it filed", () =>
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const approvals = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
          const operationId = yield* Ids.make("op");
          const buildId = yield* Ids.make("bld");
          const { send } = yield* harnessOf(
            Router.layer(ROUTER_OPTIONS).pipe(
              Layer.provide([
                UnitChanges.layer({ workerImage: "alloco/alloco:1" }),
                runner(approvals, { operationId, buildId }),
              ]),
            ),
            TestSystem.layer(),
          );
          const cookie = yield* signIn(send);
          const { project } = yield* seed(send, cookie, org);
          const create = (ref: string, approval?: string) =>
            send(`/v1/projects/${project.id}/builds`, {
              method: "POST",
              cookie,
              json: { ...SOURCE, ref },
              ...(approval === undefined ? {} : { headers: { "x-alloco-approval": approval } }),
            });

          const accepted = yield* create("main", ASKED);
          assert.strictEqual(accepted.status, 202);
          const started = yield* decodeAccepted(accepted.json);
          assert.deepStrictEqual(started, { operationId, buildId });
          const busy = yield* refused(create("busy"), 409);
          assert.strictEqual(busy.code, "build_busy");
          const asked = yield* create("ask");
          assert.strictEqual(asked.status, 202);
          const pending = yield* as(Pending)(asked.json);
          assert.deepStrictEqual(pending, {
            status: "approval_required",
            requestId: ASKED,
          });
          const carried = yield* Ref.get(approvals);
          assert.deepStrictEqual(carried, [ASKED, undefined, undefined]);
        }),
      ),
    );
  });
});
