/**
 * Archives and uploads move through the CLI a chunk at a time: a download is written as it
 * arrives, and an upload sends exactly the chunk size the node asked for.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { EXIT } from "./Exit.ts";
import { alloco, node, parsed } from "./TestNode.ts";

const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const UPLOAD = "upl_01m83gn9e8ef7bz15dxksj99sv";
const ARCHIVE = `/v1/backups/${BACKUP}/archive`;

const encoder = new TextEncoder();
const CHUNKS = [
  encoder.encode("tar-head|"),
  encoder.encode("tar-body|"),
  encoder.encode("tar-end"),
];

const STALE = {
  type: "https://alloco.dev/problems/conflict",
  title: "Request conflicts with the current state",
  status: 409,
  code: "stale_revision",
};

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  return { fs, at: (name: string) => path.join(dir, name) };
}).pipe(Effect.provide(NodeServices.layer));

describe("cli/api transfers", () => {
  it.effect("writes a downloaded archive to stdout chunk by chunk, as it arrives", () =>
    Effect.gen(function* () {
      const fake = node(({ path }) =>
        path === ARCHIVE ? { status: 200, chunks: CHUNKS } : undefined,
      );
      const ran = yield* alloco(["backup", "download", BACKUP, "--out", "-"], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, []);
      assert.deepStrictEqual(ran.stdout, CHUNKS);
    }),
  );

  it.effect("saves a download to a file, and says how much it wrote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const out = at("backup.tar");
        const fake = node(({ path }) =>
          path === ARCHIVE ? { status: 200, chunks: CHUNKS } : undefined,
        );
        const ran = yield* alloco(["backup", "download", BACKUP, "--out", out, "--json"], fake);
        assert.strictEqual(ran.code, EXIT.ok);
        const written = yield* fs.readFileString(out);
        assert.strictEqual(written, "tar-head|tar-body|tar-end");
        const printed = yield* parsed(ran.out.join("\n"));
        assert.deepStrictEqual(printed, {
          ok: true,
          backupId: BACKUP,
          path: out,
          bytes: 25,
        });
      }),
    ),
  );

  it.effect("reports a refused download by its problem and writes nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const out = at("backup.tar");
        const ran = yield* alloco(
          ["backup", "download", BACKUP, "--out", out],
          node(() => undefined),
        );
        assert.strictEqual(ran.code, EXIT.notFound);
        assert.include(ran.err.join("\n"), "Resource not found (404)");
        const left = yield* fs.exists(out);
        assert.isFalse(left);
      }),
    ),
  );

  const uploading = (local: string, refuseAt?: number) => {
    const fake = node(({ method, path }) => {
      if (method === "POST" && path === `/v1/units/${UNIT}/uploads`) {
        return {
          status: 201,
          json: {
            id: UPLOAD,
            path: "/data/world.zip",
            offset: 0,
            totalBytes: 10,
            chunkBytes: 4,
            expiresAt: "2026-12-06T12:00:00.000Z",
          },
        };
      }
      const chunk = /\/chunks\?offset=(\d+)$/u.exec(path);
      if (method === "PUT" && chunk !== null) {
        const offset = Number(chunk[1]);
        if (offset === refuseAt) return { status: 409, json: STALE };
        return {
          status: 200,
          json: {
            id: UPLOAD,
            path: "/data/world.zip",
            offset: Math.min(offset + 4, 10),
            totalBytes: 10,
            chunkBytes: 4,
            expiresAt: "2026-12-06T12:00:00.000Z",
          },
        };
      }
      if (method === "POST" && path === `/v1/uploads/${UPLOAD}/complete`) return { status: 204 };
      if (method === "DELETE" && path === `/v1/uploads/${UPLOAD}`) return { status: 204 };
      return undefined;
    });
    return Effect.map(
      alloco(["file", "upload", UNIT, "/data/world.zip", local, "--version", "new"], fake),
      (ran) => ({ ...ran, sent: fake.sent }),
    );
  };

  it.effect("uploads in the chunk size the node asked for, then completes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.zip");
        yield* fs.writeFileString(local, "0123456789");
        const ran = yield* uploading(local);
        assert.strictEqual(ran.code, EXIT.ok);
        assert.deepStrictEqual(ran.sent[0]?.body, {
          path: "/data/world.zip",
          totalBytes: 10,
          ifMatch: null,
        });
        const chunks = Arr.filter(ran.sent, (one) => one.method === "PUT");
        assert.deepStrictEqual(
          Arr.map(chunks, (one) => [one.path, one.body]),
          [
            [`/v1/uploads/${UPLOAD}/chunks?offset=0`, encoder.encode("0123")],
            [`/v1/uploads/${UPLOAD}/chunks?offset=4`, encoder.encode("4567")],
            [`/v1/uploads/${UPLOAD}/chunks?offset=8`, encoder.encode("89")],
          ],
        );
        assert.strictEqual(ran.sent.at(-1)?.path, `/v1/uploads/${UPLOAD}/complete`);
      }),
    ),
  );

  it.effect("aborts an upload whose chunk is refused, and exits as the refusal says", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.zip");
        yield* fs.writeFileString(local, "0123456789");
        const ran = yield* uploading(local, 4);
        assert.strictEqual(ran.code, EXIT.conflict);
        assert.deepStrictEqual(ran.sent.at(-1), {
          method: "DELETE",
          path: `/v1/uploads/${UPLOAD}`,
          approval: undefined,
          body: undefined,
        });
        assert.isFalse(Arr.some(ran.sent, (one) => one.path.endsWith("/complete")));
      }),
    ),
  );
});
