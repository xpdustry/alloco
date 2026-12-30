/**
 * Every registry call carries the credentials of the organisation asking: its `registry`
 * integration for the reference's registry, else the node's Docker Hub account for Docker Hub,
 * else none. An image another organisation pulled is never borrowed from the engine's cache.
 */
import { Access, Catalog, Gateway, type Ids, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { ADMIN } from "@alloco/server/access/TestAccess.ts";
import { as, bodyAs } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { created, type Node, onNode, status } from "#TestNode.ts";

const PRIVATE = "registry.example/private:1";

const app = (image: string, name = "web") => ({
  name,
  kind: "app",
  process: { image, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  start: true,
});

const integrate = Effect.fn("integrate")(function* (
  node: Node,
  org: Ids.OrgId,
  address: string,
  username: string,
) {
  const sent = yield* node.send.post(`/api/orgs/${org}/integrations`, node.cookie, {
    name: `${address} as ${username}`,
    kind: "registry",
    address,
    username,
    credential: "token",
  });
  assert.strictEqual(sent.status, 201);
  return yield* as(Gateway.Integration)(sent.json);
});

/** A second organisation, with a project of its own. */
const otherProject = Effect.fn("otherProject")(function* (node: Node) {
  const org = yield* node.send
    .post("/api/orgs", node.cookie, { name: "other", budget: ADMIN.budget })
    .pipe(bodyAs(Access.Organisation));
  return yield* node.send
    .post(`/api/orgs/${org.id}/projects`, node.cookie, { name: "theirs" })
    .pipe(bodyAs(Catalog.Project));
});

/** Creates a unit whose operation must fail, and answers the problem it failed with. */
const refusedCreate = Effect.fn("refusedCreate")(function* (
  node: Node,
  project: Ids.ProjectId,
  image: string,
) {
  const sent = yield* node.send.post(
    `/api/projects/${project}/units`,
    node.cookie,
    app(image, "borrowed"),
  );
  yield* status(sent, 201);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  const id = yield* Effect.fromNullishOr(change.operationId);
  const ended = yield* (yield* OperationRunner).awaitOperation(id);
  assert.strictEqual(ended.state, "failed");
  const read = yield* node.send.get(`/api/operations/${id}`, node.cookie);
  const { operation } = yield* as(Runtime.OperationSnapshot)(read.json);
  return operation;
});

const signedInAs = (ref: string) =>
  Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
    Effect.map(control.registryAuths, (calls) =>
      Arr.dedupe(
        Arr.map(
          Arr.filter(calls, (call) => call.ref.startsWith(ref.replace(/:[^:/]*$/u, ""))),
          (call) => call.username,
        ),
      ),
    ),
  );

layer(TestStore.platform, { buildPerTest: true })("labs/node/Registry credentials", (it) => {
  it.effect(
    "pulls a private image with its organisation's credentials, and lends it to no one",
    () =>
      onNode(function* (node) {
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.requireAuth("registry.example/private", "alice");
        const digest = yield* control.publish(PRIVATE);
        const pinned = `registry.example/private@${digest}`;
        yield* integrate(node, node.org, "registry.example", "alice");

        const unit = yield* created(node, app(PRIVATE));
        assert.strictEqual(unit.config?.process?.imageDigest, pinned);
        const signers = yield* signedInAs(PRIVATE);
        assert.deepStrictEqual(signers, ["alice"]);

        // The engine now holds the image; another organisation still cannot name it.
        const theirs = yield* otherProject(node);
        const byTag = yield* refusedCreate(node, theirs.id, PRIVATE);
        assert.include(byTag.problem, { code: "image_unresolved" });
        const byDigest = yield* refusedCreate(node, theirs.id, pinned);
        assert.include(byDigest.problem, { code: "image_unresolved" });
        assert.include(byDigest.error, "registry integration");
      }),
  );

  it.effect("never takes an image id, which no registry vouches for", () =>
    onNode(function* (node) {
      const control = yield* FakeEngine.FakeEngineControl;
      const id = "a".repeat(64);
      yield* control.addImage(`registry.example/private@sha256:${id}`, { id: `sha256:${id}` });
      const sent = yield* node.send.post(
        `/api/projects/${node.project.id}/units`,
        node.cookie,
        app(`sha256:${id}`, "borrowed"),
      );
      assert.strictEqual(sent.status, 400);
    }),
  );
});
