import { Backups, type Ids, SESSION_COOKIE } from "@alloco/contract";
import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import { freePort } from "@alloco/core/http/TestPorts.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as Router from "@alloco/server/api/Router.ts";
import { as } from "@alloco/server/api/TestHttp.ts";
import * as WebSocketTransport from "@alloco/server/api/WebSocketTransport.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as UnitFiles from "@alloco/server/storage/UnitFiles.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpRouter, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";

import { booted, created, directoryOf, game, decodeAccepted, type Node, setUp } from "#TestNode.ts";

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

layer(TestStore.platform, { buildPerTest: true })("volume backups", (it) => {
  it.effect("sends the exact lengths of local archives, files and ranges over HTTP", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* backUp(node, node.volume.id);
        const [backup] = (yield* backupsOf(node)).backups;
        assert.isDefined(backup);
        if (backup === undefined) return;
        const port = yield* freePort;
        const routes = Assembly.buildRouter({ port, origins: [] }).pipe(
          Layer.provide(
            UnitFiles.layer({ workerImage: "alloco/alloco:1" }).pipe(Layer.provide(Host.layer())),
          ),
        );
        yield* Layer.build(
          HttpRouter.serve(routes, Router.SERVE).pipe(
            Layer.provide(WebSocketTransport.layer(port)),
          ),
        );
        const client = yield* HttpClient.HttpClient;
        const get = (path: string, range?: string) =>
          client.get(`http://127.0.0.1:${port}/v1/${path}`, {
            headers: {
              cookie: `${SESSION_COOKIE}=${node.cookie}`,
              ...(range === undefined ? {} : { range }),
            },
          });
        const sent = yield* get(`backups/${backup.id}/archive`);
        assert.strictEqual(sent.status, 200);
        assert.strictEqual(sent.headers[Backups.DOWNLOAD_LENGTH_HEADER], String(backup.sizeBytes));
        assert.strictEqual(sent.headers["content-type"], "application/zstd");
        assert.include(sent.headers["content-disposition"], `${backup.id}.tar.zst`);
        assert.strictEqual(sent.headers["x-alloco-sha256"], backup.sha256);
        const archive = yield* sent.arrayBuffer;
        const bytes = new Uint8Array(archive);
        assert.strictEqual(bytes.length, backup.sizeBytes);
        assert.strictEqual(sha256Hex(bytes), backup.sha256);

        const unit = yield* created(node, game(node));
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* directoryOf(node.volume.id);
        yield* fs.makeDirectory(dir, { recursive: true });
        const data = new Uint8Array(8 * 1024 * 1024).fill(97);
        data.set([98, 99, 100], 111);
        yield* fs.writeFile(`${dir}/map.bin`, data);
        const url = `units/${unit.id}/files/download?path=/data/map.bin`;
        const whole = yield* get(url);
        assert.strictEqual(whole.status, 200);
        assert.strictEqual(whole.headers["content-length"], String(data.length));
        const body = yield* whole.arrayBuffer;
        const downloaded = new Uint8Array(body);
        assert.strictEqual(sha256Hex(downloaded), sha256Hex(data));
        const part = yield* get(url, "bytes=111-113");
        assert.strictEqual(part.status, 206);
        assert.strictEqual(part.headers["content-length"], "3");
        assert.strictEqual(part.headers["content-range"], `bytes 111-113/${data.length}`);
        const text = yield* part.text;
        assert.strictEqual(text, "bcd");
      }).pipe(Effect.provide(Client.layer)),
    ),
  );
});
