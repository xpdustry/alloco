/**
 * The node as `install.sh` runs it: in a container of its own that binds the volumes root, so
 * every volume's directory is inside one of its mounts. That container is
 * the node, never a foreign writer: a game with a new volume is created and started beside it,
 * while any other container binding the same root still blocks the work.
 */
import { Ids } from "@alloco/contract";
import { SELF } from "@alloco/runtime/engine/containerd/ContainerExtensionCodecs.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { assert, layer } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Lab from "./Lab.ts";

const OWN = "alloco-lab-own-node";

/** A stand-in for the node's own container: the volumes root bound read-write, as install.sh does. */
const nodeLike = (name: string, root: string) =>
  Lab.byHand(
    {
      name,
      image: Lab.TOOLS_TAG,
      mounts: [{ source: `${root}/volumes`, target: `${root}/volumes` }],
      options: name === OWN ? [`--label=${SELF}=${name}`] : [],
    },
    ["sleep", "600"],
  );

const decodeAccepted = Schema.decodeUnknownEffect(Schema.Struct({ operationId: Ids.OperationId }));

/** The echo game on a new volume of `scene`'s project, created as one request. */
const createGame = Effect.fn("createGame")(function* (scene: Lab.Scene, name: string) {
  const sent = yield* scene.send(`/v1/projects/${scene.project.id}/units`, {
    method: "POST",
    cookie: scene.cookie,
    json: {
      ...Lab.echoGame(scene),
      name,
      mounts: [{ create: { name: `${name}-fresh`, capBytes: 64 * 1024 * 1024 }, target: "/data" }],
    },
  });
  assert.strictEqual(sent.status, 201);
  const { operationId } = yield* decodeAccepted(sent.json);
  return yield* Effect.flatMap(OperationRunner, (operationRunner) =>
    operationRunner.awaitOperation(operationId),
  );
});

const asNode = (name: string) =>
  ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord({ ALLOCO_NODE_CONTAINER: name }), {
    asPrimary: true,
  });

layer(Lab.platform, { excludeTestServices: true })("Lab: the node's own container", (it) => {
  it.effect(
    "creates a game beside the node's own container, and refuses one beside any other container",
    () =>
      Lab.live(({ root }) =>
        Effect.gen(function* () {
          yield* Lab.toolsImage;
          // The scene's own volume is prepared first: only then do the containers come.
          const scene = yield* Lab.setUp("/data/eula.txt");
          yield* nodeLike(OWN, root);
          const done = yield* createGame(scene, "own");
          assert.strictEqual(done.state, "done", done.error ?? "");

          yield* nodeLike("alloco-lab-other-node", root);
          const refused = yield* createGame(scene, "other");
          assert.strictEqual(refused.state, "failed");
          assert.include(refused.error ?? "", "alloco-lab-other-node");
        }),
      ).pipe(Effect.provide(asNode(OWN))),
  );
});
