/**
 * Which image a server runs: a tag or digest is asked of its registry when a server is made, its
 * image is changed or its recipe is run again; a restart runs the digest it saved, whatever the
 * registry says or whether it answers at all.
 */
import { Catalog, type Ids, Runtime } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import {
  booted,
  created,
  done,
  edited,
  type Node,
  powered,
  recipeOf,
  recipeRun,
  setUp,
  unitOf,
} from "#TestNode.ts";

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

const RECIPE = `
slug: tagged
name: Tagged
runtime:
  image: ${TAG}
  user: { uid: 1000, gid: 1000 }
  cmd: ["serve"]
  workingDir: /data
volumes:
  - name: world
    target: /data
install:
  - name: Download
    shell: { script: "echo installing" }
update:
  - name: Upgrade
    shell: { script: "echo updating" }
`;

const taggedGame = Effect.fn("taggedGame")(function* (node: Node) {
  const revision = yield* recipeOf(node, { slug: "tagged", name: "Tagged", yaml: RECIPE });
  return yield* created(node, {
    name: "game",
    kind: "game",
    recipeRevisionId: revision,
    mounts: [{ volumeId: node.volume.id, target: "/data" }],
    start: true,
  });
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
  const sent = yield* node.send(`/v1/operations/${id}`, { cookie: node.cookie });
  const { operation } = yield* as(Runtime.OperationSnapshot)(sent.json);
  assert.strictEqual(operation.state, "failed");
  return operation;
});

const send = (node: Node, method: "PATCH" | "POST", path: string, json: unknown) =>
  node
    .send(path, { method, cookie: node.cookie, json })
    .pipe(Effect.flatMap((sent) => as(Catalog.UnitChange)(sent.json)));

layer(TestStore.platform, { buildPerTest: true })("labs/node/Image pinning", (it) => {
  it.effect("pins a new server to what the registry holds, not to a stale local tag", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const fresh = yield* staleTag(TAG);
        const unit = yield* created(node, app(TAG));
        assert.strictEqual(pinnedTo(unit), fresh);
        const image = yield* madeFrom;
        assert.strictEqual(image, fresh);
      }),
    ),
  );

  it.effect("records the digest of the repository asked for, pulling nothing it holds", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        const mine = "registry.example/app@sha256:bbbb";
        yield* control.addImage(TAG, { repoDigests: ["mirror.example/app@sha256:aaaa", mine] });
        const unit = yield* created(node, app(TAG));
        assert.strictEqual(pinnedTo(unit), mine);
        const calls = yield* registryCalls;
        assert.deepStrictEqual(calls, ["resolve image"]);
      }),
    ),
  );

  it.effect("asks the registry again only when an edit changes the image", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        const unit = yield* created(node, app(TAG));
        const first = pinnedTo(unit);

        // The tag moves, and the server's command changes: it keeps the image it has.
        yield* control.publish(TAG);
        const before = yield* registryCalls;
        const renamed = yield* edited(node, unit.id, { process: process(TAG, ["serve", "-v"]) });
        assert.strictEqual(pinnedTo(renamed), first);
        const after = yield* registryCalls;
        assert.deepStrictEqual(after, before);

        const fresh = yield* staleTag(NEXT);
        const moved = yield* edited(node, unit.id, { process: process(NEXT) });
        assert.strictEqual(pinnedTo(moved), fresh);
      }),
    ),
  );

  it.effect("restarts the saved digest with the registry unreachable", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
    ),
  );

  it.effect(
    "refuses a create or an image change it cannot resolve, leaving things as they were",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const control = yield* FakeEngine.FakeEngineControl;
          yield* control.addImage(TAG);
          yield* control.addImage(NEXT);
          const unit = yield* created(node, app(TAG));
          yield* unreachableRegistry;

          const change = yield* send(node, "PATCH", `/v1/units/${unit.id}`, {
            revision: unit.revision,
            process: process(NEXT),
          });
          const refused = yield* failed(node, change.operationId);
          assert.include(refused.error, `Cannot resolve ${NEXT} at its registry`);
          assert.include(refused.problem, { code: "image_unresolved" });
          const kept = yield* unitOf(node, unit.id);
          assert.strictEqual(pinnedTo(kept), pinnedTo(unit));
          assert.strictEqual(kept.revision, unit.revision);

          const creating = yield* send(
            node,
            "POST",
            `/v1/projects/${node.project.id}/units`,
            app(NEXT, "other"),
          );
          const undone = yield* failed(node, creating.operationId);
          assert.include(undone.problem, { code: "image_unresolved" });
          const gone = yield* node.send(`/v1/units/${creating.unit.id}`, { cookie: node.cookie });
          assert.strictEqual(gone.status, 404);
        }),
      ),
  );

  it.effect("tells a registry that took too long from an engine that is away", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        yield* control.addImage(NEXT);
        const unit = yield* created(node, app(TAG));

        yield* control.failNext("resolve image", 1, "registry-timeout");
        const slow = yield* send(node, "PATCH", `/v1/units/${unit.id}`, {
          revision: unit.revision,
          process: process(NEXT),
        });
        const refused = yield* failed(node, slow.operationId);
        assert.include(refused.problem, { code: "image_unresolved" });
        assert.include(refused.error, "the registry did not answer");

        yield* control.failNext("resolve image", 1, "offline");
        const away = yield* send(node, "PATCH", `/v1/units/${unit.id}`, {
          revision: unit.revision,
          process: process(NEXT),
        });
        const down = yield* failed(node, away.operationId);
        assert.notInclude(down.error, "Cannot resolve");
      }),
    ),
  );

  it.effect("moves a game to its tag's newest image when its recipe is run again", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.addImage(TAG);
        const game = yield* taggedGame(node);
        const digest = yield* control.publish(TAG);
        const updating = yield* recipeRun(node, game.id, "update");
        yield* done(updating);
        const updated = yield* unitOf(node, game.id);
        const fresh = `registry.example/app@${digest}`;
        assert.strictEqual(pinnedTo(updated), fresh);
        assert.strictEqual(updated.observedState, "running");
        const image = yield* madeFrom;
        assert.strictEqual(image, fresh);

        // With the registry away it fails before anything stops.
        yield* control.publish(TAG);
        yield* unreachableRegistry;
        const stops = Effect.map(
          control.calls,
          Arr.filter((call) => call === "stop container"),
        );
        const before = yield* stops;
        const again = yield* recipeRun(node, game.id, "update");
        const refused = yield* failed(node, again);
        assert.include(refused.problem, { code: "image_unresolved" });
        const after = yield* stops;
        assert.deepStrictEqual(after, before);
        const kept = yield* unitOf(node, game.id);
        assert.strictEqual(pinnedTo(kept), fresh);
        assert.strictEqual(kept.observedState, "running");
      }),
    ),
  );

  it.effect("asks the registry for a digest too, whatever copy the engine holds", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const image = "registry.example/paper@sha256:abc";
        const unit = yield* created(node, app(image));
        assert.strictEqual(pinnedTo(unit), image);
        const calls = yield* registryCalls;
        assert.deepStrictEqual(calls, ["resolve image"]);

        yield* unreachableRegistry;
        const creating = yield* send(
          node,
          "POST",
          `/v1/projects/${node.project.id}/units`,
          app(image, "other"),
        );
        const refused = yield* failed(node, creating.operationId);
        assert.include(refused.problem, { code: "image_unresolved" });
      }),
    ),
  );
});
