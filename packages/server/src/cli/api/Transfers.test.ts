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

import { PollInterval } from "./Calls.ts";
import { EXIT } from "./Exit.ts";
import { type Answer, alloco, node, operationAt, parsed } from "./TestNode.ts";

const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
const UNIT = "unt_01m83gn9e8ef7bz15dxksj99sv";
const UPLOAD = "upl_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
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

  it.effect("saves a file of any size from a unit's volumes as it arrives", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const out = at("region.mca");
        const fake = node(({ path }) =>
          path === `/v1/units/${UNIT}/files/download?path=%2Fdata%2Fr.mca`
            ? { status: 200, chunks: CHUNKS }
            : undefined,
        );
        const ran = yield* alloco(
          ["file", "download", UNIT, "/data/r.mca", "--out", out, "--json"],
          fake,
        );
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        const written = yield* fs.readFileString(out);
        assert.strictEqual(written, "tar-head|tar-body|tar-end");
        const printed = yield* parsed(ran.out.join("\n"));
        assert.deepStrictEqual(printed, {
          ok: true,
          path: "/data/r.mca",
          out,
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

  /** A node taking the upload, refusing the chunk at `refuseAt`, then reading its landing as `landing`. */
  const uploading = (
    local: string,
    refuseAt?: number,
    landing: ReadonlyArray<Answer> = [operationAt(OPERATION, "done")],
  ) => {
    let reads = 0;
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
      if (method === "POST" && path === `/v1/uploads/${UPLOAD}/complete`) {
        return { status: 202, json: { operationId: OPERATION } };
      }
      if (method === "GET" && path === `/v1/operations/${OPERATION}`) {
        reads += 1;
        return landing[Math.min(reads, landing.length) - 1];
      }
      if (method === "DELETE" && path === `/v1/uploads/${UPLOAD}`) return { status: 204 };
      return undefined;
    });
    return Effect.map(
      alloco(["file", "upload", UNIT, "/data/world.zip", local, "--version", "new"], fake),
      (ran) => ({
        ...ran,
        sent: fake.sent,
        aborted: Arr.some(fake.sent, (one) => one.method === "DELETE"),
      }),
    ).pipe(Effect.provideService(PollInterval, "1 millis"));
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
        assert.deepStrictEqual(
          Arr.map(ran.sent.slice(-2), (one) => one.path),
          [`/v1/uploads/${UPLOAD}/complete`, `/v1/operations/${OPERATION}`],
        );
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

  it.live("keeps an accepted upload through failed reads of its landing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.zip");
        yield* fs.writeFileString(local, "0123456789");
        const ran = yield* uploading(local, undefined, [
          operationAt(OPERATION, "running"),
          { status: 502 },
          { status: 0 },
          operationAt(OPERATION, "done"),
        ]);
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        assert.isFalse(ran.aborted);
        const lost = yield* uploading(local, undefined, [{ status: 404 }]);
        assert.strictEqual(lost.code, EXIT.notFound);
        assert.isFalse(lost.aborted);
      }),
    ),
  );

  it.live("aborts an upload the node refused to land, and exits as the refusal says", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.zip");
        yield* fs.writeFileString(local, "0123456789");
        const ran = yield* uploading(local, undefined, [
          operationAt(OPERATION, "failed", {
            problem: { ...STALE, detail: "/data/world.zip changed since it was read." },
          }),
        ]);
        assert.strictEqual(ran.code, EXIT.conflict);
        assert.isTrue(ran.aborted);
      }),
    ),
  );
});
