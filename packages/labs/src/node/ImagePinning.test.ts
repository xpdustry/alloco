/**
 * Which image a server runs: a tag or digest is asked of its registry when a server is made, its
 * image is changed or its recipe is run again; a restart runs the digest it saved, whatever the
 * registry says or whether it answers at all.
 */
import { Catalog, type Ids, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, bodyAs } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { created, type Node, powered, unitOf, onNode } from "#TestNode.ts";

const TAG = "registry.example/app:latest";
const NEXT = "registry.example/app:main";

const process = (image: string, cmd: ReadonlyArray<string> = ["serve"]) => ({
  image,
  user: { uid: 1000, gid: 1000 },
  cmd,
});

const app = (image: string, name = "web") => ({
  name,
  kind: "app",
  process: process(image),
  start: true,
});

const pinnedTo = (unit: Catalog.Unit) => unit.config?.process?.imageDigest;

/** The image the last server container was made from. */
const madeFrom = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  const made = yield* control.created;
  const servers = Arr.filter(made, (each) => each.resolved.labels["alloco.kind"] === "server");
  return (yield* Effect.fromOption(Arr.last(servers))).resolved.image;
});

/** A tag whose local copy is behind what the registry now holds under it. */
const staleTag = Effect.fn("staleTag")(function* (tag: string) {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(tag);
  const digest = yield* control.publish(tag);
  return `registry.example/app@${digest}`;
});

const unreachableRegistry = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  control.failNext("resolve image", 100, "server"),
);

const registryCalls = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(
    control.calls,
    Arr.filter((call) => call === "resolve image" || call === "pull image"),
  ),
);

/** The operation a refused change ended as, as the API shows it. */
const failed = Effect.fn("failed")(function* (node: Node, operationId: Ids.OperationId | null) {
  const id = yield* Effect.fromNullishOr(operationId);
  yield* (yield* OperationRunner).awaitOperation(id);
  const sent = yield* node.send.get(`/api/operations/${id}`, node.cookie);
  const { operation } = yield* as(Runtime.OperationSnapshot)(sent.json);
  assert.strictEqual(operation.state, "failed");
  return operation;
});

const send = (node: Node, method: "PATCH" | "POST", path: string, json: unknown) =>
  node.send(path, { method, cookie: node.cookie, json }).pipe(bodyAs(Catalog.UnitChange));

layer(TestStore.platform, { buildPerTest: true })("labs/node/Image pinning", (it) => {
  it.effect("pins a new server to what the registry holds, not to a stale local tag", () =>
    onNode(function* (node) {
      const fresh = yield* staleTag(TAG);
      const unit = yield* created(node, app(TAG));
      assert.strictEqual(pinnedTo(unit), fresh);
      const image = yield* madeFrom;
      assert.strictEqual(image, fresh);
    }),
  );

  it.effect("restarts the saved digest with the registry unreachable", () =>
    onNode(function* (node) {
      const control = yield* FakeEngine.FakeEngineControl;
      yield* control.addImage(TAG);
      const unit = yield* created(node, app(TAG));
      const saved = pinnedTo(unit);
      yield* control.publish(TAG);
      yield* unreachableRegistry;
      const before = yield* registryCalls;

      const restarted = yield* powered(node, unit.id, "restart");
      assert.strictEqual(restarted.observedState, "running");
      yield* powered(node, unit.id, "stop");
      const started = yield* powered(node, unit.id, "start");
      assert.strictEqual(pinnedTo(started), saved);
      const image = yield* madeFrom;
      assert.strictEqual(image, saved);
      const after = yield* registryCalls;
      assert.deepStrictEqual(after, before);
    }),
  );

  it.effect(
    "refuses a create or an image change it cannot resolve, leaving things as they were",
    () =>
      onNode(function* (node) {
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        yield* control.addImage(NEXT);
        const unit = yield* created(node, app(TAG));
        yield* unreachableRegistry;

        const change = yield* send(node, "PATCH", `/api/units/${unit.id}`, {
          revision: unit.revision,
          process: process(NEXT),
        });
        const refused = yield* failed(node, change.operationId);
        assert.include(refused.error, `Cannot resolve ${NEXT} at its registry`);
        assert.include(refused.problem, { code: "image_unresolved" });
        const kept = yield* unitOf(node, unit.id);
        assert.strictEqual(pinnedTo(kept), pinnedTo(unit));
        assert.strictEqual(kept.revision, unit.revision);

        const creating = yield* send(node, "POST", `/api/projects/${node.project.id}/units`, {
          ...app(NEXT, "other"),
          mounts: [{ create: { name: "other-data", capBytes: 64 * 1024 ** 2 }, target: "/data" }],
        });
        const undone = yield* failed(node, creating.operationId);
        assert.include(undone.problem, { code: "image_unresolved" });
        const gone = yield* node.send.get(`/api/units/${creating.unit.id}`, node.cookie);
        assert.strictEqual(gone.status, 404);
        const volumes = yield* TestAccess.select`SELECT name FROM volume WHERE deleted_at IS NULL`;
        assert.deepStrictEqual(volumes, [["world"]], "nor is the volume made for it left");
      }),
  );
});
