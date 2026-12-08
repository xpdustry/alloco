import { Backups, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { HttpServerResponse } from "effect/http";
import * as Stream from "effect/Stream";

import { as } from "#api/TestHttp.ts";
import { sha256Hex } from "#crypto/Crypto.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, decodeAccepted, type Node, setUp } from "./TestNode.ts";

const backUp = Effect.fn("backUp")(function* (node: Node, volume: Ids.VolumeId) {
  const sent = yield* node.send(`/v1/volumes/${volume}/backups`, {
    method: "POST",
    cookie: node.cookie,
  });
  const { operationId } = yield* decodeAccepted(sent.json);
  const operationRunner = yield* OperationRunner;
  const done = yield* operationRunner.awaitOperation(operationId);
  assert.strictEqual(done.state, "done", done.error ?? "");
});

const backupsOf = (node: Node) =>
  node
    .send(`/v1/projects/${node.project.id}/backups`, { cookie: node.cookie })
    .pipe(Effect.flatMap((read) => as(Backups.BackupList)(read.json)));

/** The whole body of a streamed answer. */
const bodyOf = Effect.fn("bodyOf")(function* (response: HttpServerResponse.HttpServerResponse) {
  const body = response.body;
  if (body._tag !== "Stream") return yield* Effect.die("expected a streamed body");
  const chunks = yield* body.stream.pipe(Stream.orDie, Stream.runCollect);
  return Buffer.concat(Arr.map(Arr.fromIterable(chunks), (chunk) => Buffer.from(chunk)));
});

layer(TestStore.platform, { buildPerTest: true })("volume backups", (it) => {
  it.effect("downloads a finished backup's archive with its checksum", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* backUp(node, node.volume.id);
        const [backup] = (yield* backupsOf(node)).backups;
        assert.isDefined(backup);
        if (backup === undefined) return;
        const sent = yield* node.send(`/v1/backups/${backup.id}/archive`, { cookie: node.cookie });
        assert.strictEqual(sent.status, 200);
        assert.strictEqual(sent.headers["content-type"], "application/zstd");
        assert.include(sent.headers["content-disposition"], `${backup.id}.tar.zst`);
        assert.strictEqual(sent.headers["x-alloco-sha256"], backup.sha256);
        const bytes = yield* bodyOf(sent.response);
        assert.strictEqual(bytes.length, backup.sizeBytes);
        assert.strictEqual(sha256Hex(bytes), backup.sha256);
      }),
    ),
  );
});
