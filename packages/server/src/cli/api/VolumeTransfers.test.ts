/**
 * `alloco volume export` waits for the node's copy before downloading it, and `alloco volume
 * import` uploads a file with its length, so the node can refuse it before reading any of it,
 * then restores the volume from the upload.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { EXIT } from "./Exit.ts";
import { alloco, node, operationAt, parsed } from "./TestNode.ts";
import { summaryLine } from "./Transfers.ts";

const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
const OPERATION = "op_01m83gn9e8ef7bz15dxksj99sv";
const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";

const UPLOADED = {
  id: BACKUP,
  projectId: "prj_01m83gn9e8ef7bz15dxksj99sv",
  policyId: null,
  kind: "uploaded",
  volume: { id: VOLUME, name: "world" },
  destination: { kind: "local" },
  state: "done",
  sizeBytes: 10,
  sha256: "0".repeat(64),
  includesManagedFiles: false,
  format: "tar.zst",
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: "2026-12-07T12:00:01.000Z",
  expiresAt: "2026-12-08T12:00:01.000Z",
};

const encoder = new TextEncoder();
const CHUNKS = [encoder.encode("zstd-head|"), encoder.encode("zstd-end")];

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  return { fs, at: (name: string) => path.join(dir, name) };
}).pipe(Effect.provide(NodeServices.layer));

describe("cli/api volume transfers", () => {
  it("sums a piped transfer up in one line once it ends", () => {
    assert.strictEqual(
      summaryLine("uploading", 12 * 1024 * 1024, 4000),
      "uploading 12 MiB in 4.0 s (3 MiB/s)",
    );
    assert.strictEqual(summaryLine("downloading", 0, 0), "downloading 0 B in 0.0 s");
  });

  it.effect("exports by waiting for the copy, then saving its archive", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const out = at("world.tar.zst");
        const fake = node(({ method, path }) => {
          if (method === "POST" && path === `/v1/volumes/${VOLUME}/backups?kind=export`) {
            return { status: 202, json: { operationId: OPERATION, backupId: BACKUP } };
          }
          if (path === `/v1/operations/${OPERATION}`) return operationAt(OPERATION, "done");
          if (path === `/v1/backups/${BACKUP}/archive`) {
            return { status: 200, chunks: CHUNKS };
          }
          return undefined;
        });
        const ran = yield* alloco(["volume", "export", VOLUME, "-o", out, "--json"], fake);
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        const written = yield* fs.readFileString(out);
        assert.strictEqual(written, "zstd-head|zstd-end");
        const printed = yield* parsed(ran.out.join("\n"));
        assert.deepStrictEqual(printed, {
          ok: true,
          volumeId: VOLUME,
          operationId: OPERATION,
          backupId: BACKUP,
          path: out,
          bytes: 18,
        });
      }),
    ),
  );

  it.effect("downloads nothing from an export that failed", () =>
    Effect.gen(function* () {
      const fake = node(({ method, path }) => {
        if (method === "POST") {
          return { status: 202, json: { operationId: OPERATION, backupId: BACKUP } };
        }
        if (path === `/v1/operations/${OPERATION}`) {
          return operationAt(OPERATION, "failed", { error: "copy failed" });
        }
        return undefined;
      });
      const ran = yield* alloco(["volume", "export", VOLUME, "-o", "-"], fake);
      assert.strictEqual(ran.code, EXIT.operationFailed);
      assert.deepStrictEqual(ran.stdout, []);
      assert.isFalse(fake.sent.some(({ path }) => path.endsWith("/archive")));
    }),
  );

  it.effect("imports a file as one upload naming its length, then restores from it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.tar.zst");
        yield* fs.writeFileString(local, "0123456789");
        const fake = node(({ method, path }) => {
          if (method === "POST" && path === `/v1/volumes/${VOLUME}/uploads`) {
            return { status: 201, json: UPLOADED };
          }
          if (method === "POST" && path === `/v1/backups/${BACKUP}/restore`) {
            return { status: 202, json: { operationId: OPERATION } };
          }
          return undefined;
        });
        const ran = yield* alloco(
          ["volume", "import", VOLUME, local, "--replace", "--keep-stopped"],
          fake,
        );
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        const [upload, restore] = fake.sent;
        assert.strictEqual(fake.headers[0]?.["content-length"], "10");
        assert.deepStrictEqual(upload?.body, encoder.encode("0123456789"));
        assert.deepStrictEqual(restore?.body, { keepStopped: true });
        assert.include(ran.out.join("\n"), OPERATION);
      }),
    ),
  );

  it.effect("names the kept upload when its restore is refused", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.tar");
        yield* fs.writeFileString(local, "0123456789");
        const fake = node(({ method, path }) => {
          if (method === "POST" && path === `/v1/volumes/${VOLUME}/uploads`) {
            return { status: 201, json: UPLOADED };
          }
          return {
            status: 409,
            json: {
              type: "https://alloco.dev/problems/conflict",
              title: "Conflict",
              status: 409,
              code: "volume_in_use",
              detail: "The servers using this volume changed. Try again.",
            },
          };
        });
        const ran = yield* alloco(["volume", "import", VOLUME, local, "--replace"], fake);
        assert.notStrictEqual(ran.code, EXIT.ok);
        assert.include(ran.err.join("\n"), `alloco backup restore ${BACKUP}\``);
        const stopped = yield* alloco(
          ["volume", "import", VOLUME, local, "--replace", "--keep-stopped"],
          fake,
        );
        assert.include(stopped.err.join("\n"), `alloco backup restore ${BACKUP} --keep-stopped\``);
      }),
    ),
  );

  it.effect("names the kept upload when the restore it waits on fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.tar");
        yield* fs.writeFileString(local, "0123456789");
        const error = `backup ${BACKUP} was refused: a/../b: ".." is refused`;
        const fake = node(({ method, path }) => {
          if (method === "POST" && path === `/v1/volumes/${VOLUME}/uploads`) {
            return { status: 201, json: UPLOADED };
          }
          if (method === "POST" && path === `/v1/backups/${BACKUP}/restore`) {
            return { status: 202, json: { operationId: OPERATION } };
          }
          if (path === `/v1/operations/${OPERATION}`) {
            return operationAt(OPERATION, "failed", { error });
          }
          return undefined;
        });
        const command = ["volume", "import", VOLUME, local, "--replace", "--wait"];
        const ran = yield* alloco(command, fake);
        assert.strictEqual(ran.code, EXIT.operationFailed, ran.err.join("\n"));
        assert.include(ran.err.join("\n"), '".." is refused');
        assert.include(ran.err.join("\n"), `hint: the archive is kept as ${BACKUP}`);
        const json = yield* alloco([...command, "--json"], fake);
        const printed = yield* parsed(json.out.join("\n"));
        assert.deepStrictEqual(printed, {
          error: {
            title: "operation failed",
            detail: error,
            operationId: OPERATION,
            hint: `the archive is kept as ${BACKUP}; import it again with \`alloco backup restore ${BACKUP}\``,
          },
        });
      }),
    ),
  );

  it.effect("reports an import the node refused as too large", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.tar");
        yield* fs.writeFileString(local, "0123456789");
        const fake = node(() => ({
          status: 413,
          json: {
            type: "https://alloco.dev/problems/payload-too-large",
            title: "Request body too large",
            status: 413,
            detail: "The archive is 10 B and this volume takes at most 5 B.",
            limitBytes: 5,
          },
        }));
        const ran = yield* alloco(["volume", "import", VOLUME, local, "--replace"], fake);
        assert.notStrictEqual(ran.code, EXIT.ok);
        assert.include(ran.err.join("\n"), "takes at most 5 B");
      }),
    ),
  );

  it.effect("refuses an import without --replace before sending anything", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fs, at } = yield* scratch;
        const local = at("world.tar");
        yield* fs.writeFileString(local, "0123456789");
        const fake = node(() => undefined);
        const ran = yield* alloco(["volume", "import", VOLUME, local], fake);
        assert.strictEqual(ran.code, EXIT.invalid);
        assert.include(ran.err.join("\n"), "pass --replace");
        assert.deepStrictEqual(fake.sent, []);
      }),
    ),
  );
});
