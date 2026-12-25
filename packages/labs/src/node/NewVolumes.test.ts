import { Catalog, Runtime } from "@alloco/contract";
import { isPrepared } from "@alloco/runtime/engine/VolumePresence.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { PREPARATION_STEPS } from "@alloco/server/storage/VolumeProvisioner.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import { booted, IMAGE, type Node, setUp, unitNamed } from "#TestNode.ts";

const MiB = 1024 * 1024;

const webWith = (mounts: ReadonlyArray<unknown>) => ({
  name: "web",
  kind: "app",
  process: { image: IMAGE, user: { uid: 2000, gid: 2000 }, cmd: ["serve"] },
  mounts,
});

const create = (node: Node, json: unknown) =>
  node.send(`/v1/projects/${node.project.id}/units`, { method: "POST", cookie: node.cookie, json });

const volumesOf = (node: Node) =>
  node
    .send(`/v1/projects/${node.project.id}/volumes`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Runtime.VolumeList)(sent.json)));

layer(TestStore.platform, { buildPerTest: true })("labs/node/NewVolumes", (it) => {
  it.effect("makes a server's new volume with it, its own and prepared, in one operation", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const sent = yield* create(
          node,
          webWith([{ create: { name: "web_data", capBytes: 32 * MiB }, target: "/srv" }]),
        );
        const sentBody = yield* jsonText(sent.json);
        assert.strictEqual(sent.status, 201, sentBody);
        const change = yield* as(Catalog.UnitChange)(sent.json);
        const operationId = yield* Effect.fromNullishOr(change.operationId);
        const operation = yield* (yield* OperationRunner).awaitOperation(operationId);
        assert.strictEqual(operation.state, "done", operation.error ?? "");

        const volume = Arr.findFirst(
          (yield* volumesOf(node)).volumes,
          (each) => each.name === "web_data",
        );
        if (volume._tag === "None") return assert.fail("the volume was not made");
        const web = yield* unitNamed(node, "web");
        assert.strictEqual(volume.value.capBytes, 32 * MiB);
        assert.deepStrictEqual([volume.value.ownerUid, volume.value.ownerGid], [2000, 2000]);
        assert.deepStrictEqual(
          Arr.map(volume.value.mounters, (mounter) => [mounter.unitName, mounter.target]),
          [["web", "/srv"]],
        );
        assert.isTrue(web._tag === "Some");
        const readDb = yield* ReadDb;
        const record = yield* readDb.read(VolumeRows.fetchVolume(volume.value.id));
        assert.isTrue(
          record.allocation !== null && isPrepared(record.allocation.preparation),
          "prepared",
        );
        // The only volume the create mounts: these steps are its own.
        assert.includeMembers(
          Arr.map(operation.steps, (step) => step.tag),
          [PREPARATION_STEPS.allocate, PREPARATION_STEPS.handOver],
          "by the create's own operation",
        );
      }),
    ),
  );

  it.effect("refuses a new volume named as one the project has, making nothing", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const sent = yield* create(
          node,
          webWith([{ create: { name: node.volume.name, capBytes: MiB }, target: "/a" }]),
        );
        const body = yield* jsonText(sent.json);
        assert.strictEqual(sent.status, 409, body);
        assert.include(body, node.volume.name);
        const web = yield* unitNamed(node, "web");
        assert.isTrue(web._tag === "None");
      }),
    ),
  );
});
