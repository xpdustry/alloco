/**
 * Archives and uploads move through the CLI a chunk at a time: a download is written as it
 * arrives, and an upload sends exactly the chunk size the node asked for.
 */
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { PollInterval } from "./ApiCalls.ts";
import { summaryLine } from "./ArchiveTransferClient.ts";
import { EXIT } from "./CliErrors.ts";
import { type Answer, alloco, node, operationAt, parsed, OPERATION, UNIT } from "./TestApi.ts";

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  return { fs, at: (name: string) => path.join(dir, name) };
}).pipe(Effect.provide(BunServices.layer));

const archive = Effect.fn("archive")(function* (name: string) {
  const { fs, at } = yield* scratch;
  const local = at(name);
  yield* fs.writeFileString(local, "0123456789");
  return local;
});

const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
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

describe("cli/api transfers", () => {
  const download = () =>
    node(({ path }) => (path === ARCHIVE ? { status: 200, chunks: CHUNKS } : undefined));
  it.effect("writes a downloaded archive to stdout chunk by chunk, as it arrives", () =>
    Effect.gen(function* () {
      const fake = download();
      const ran = yield* alloco(["backup", "download", BACKUP, "--out", "-"], fake);
      assert.strictEqual(ran.code, EXIT.ok);
      assert.deepStrictEqual(ran.out, []);
      assert.deepStrictEqual(ran.stdout, CHUNKS);
    }),
  );

  it.effect("saves a download to a file, and says how much it wrote", () =>
    Effect.gen(function* () {
      const { fs, at } = yield* scratch;
      const out = at("backup.tar");
      const fake = download();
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
  );

  it.effect("saves a file of any size from a unit's volumes as it arrives", () =>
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
  );

  it.effect("reports a refused download by its problem and writes nothing", () =>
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
  );

  /** A node taking the upload, refusing the chunk at `refuseAt`, then reading its landing as `landing`. */
  const uploading = (
    local: string,
    refuseAt?: number,
    landing: ReadonlyArray<Answer> = [operationAt(OPERATION, "done")],
  ) => {
    const upload = (offset: number) => ({
      id: UPLOAD,
      path: "/data/world.zip",
      offset,
      totalBytes: 10,
      chunkBytes: 4,
      expiresAt: "2026-12-06T12:00:00.000Z",
    });
    let reads = 0;
    const fake = node(({ method, path }) => {
      if (method === "POST" && path === `/v1/units/${UNIT}/uploads`) {
        return { status: 201, json: upload(0) };
      }
      const chunk = /\/chunks\?offset=(\d+)$/u.exec(path);
      if (method === "PUT" && chunk !== null) {
        const offset = Number(chunk[1]);
        if (offset === refuseAt) return { status: 409, json: STALE };
        return { status: 200, json: upload(Math.min(offset + 4, 10)) };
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
        aborted: Arr.some(fake.sent, (one) => one.method === "DELETE"),
      }),
    ).pipe(Effect.provideService(PollInterval, "1 millis"));
  };

  it.effect("uploads in the chunk size the node asked for, then completes", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.zip");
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
  );

  it.effect("aborts an upload whose chunk is refused, and exits as the refusal says", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.zip");
      const ran = yield* uploading(local, 4);
      assert.strictEqual(ran.code, EXIT.conflict);
      assert.deepStrictEqual(ran.sent.at(-1), {
        method: "DELETE",
        path: `/v1/uploads/${UPLOAD}`,
        body: undefined,
      });
      assert.isFalse(Arr.some(ran.sent, (one) => one.path.endsWith("/complete")));
    }),
  );

  it.live("keeps an accepted upload through failed reads of its landing", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.zip");
      const ran = yield* uploading(local, undefined, [
        operationAt(OPERATION, "running"),
        { status: 502 },
        { status: 0 },
        operationAt(OPERATION, "done"),
      ]);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      assert.isFalse(ran.aborted);
      const lost = yield* uploading(local, undefined, [{ status: 404 }]);
      assert.strictEqual(lost.code, EXIT.waitTimedOut, "accepted, its end unknown");
      assert.isFalse(lost.aborted);
    }),
  );

  it.live("aborts an upload the node refused to land, and exits as the refusal says", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.zip");
      const ran = yield* uploading(local, undefined, [
        operationAt(OPERATION, "failed", {
          problem: { ...STALE, detail: "/data/world.zip changed since it was read." },
        }),
      ]);
      assert.strictEqual(ran.code, EXIT.conflict);
      assert.isTrue(ran.aborted);
    }),
  );
});

const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";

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
  saveUnconfirmed: false,
  format: "tar.zst",
  createdAt: "2026-12-07T12:00:00.000Z",
  finishedAt: "2026-12-07T12:00:01.000Z",
  expiresAt: "2026-12-08T12:00:01.000Z",
};

const accepted = { status: 202, json: { operationId: OPERATION } };
const importing = (restore: Answer, operation: Answer = operationAt(OPERATION, "done")) =>
  node(({ method, path }) => {
    if (method === "POST" && path === `/v1/volumes/${VOLUME}/uploads`) {
      return { status: 201, json: UPLOADED };
    }
    if (method === "POST" && path === `/v1/backups/${BACKUP}/restore`) return restore;
    if (method === "GET" && path === `/v1/operations/${OPERATION}`) return operation;
    return undefined;
  });

describe("cli/api volume transfers", () => {
  it("sums a piped transfer up in one line once it ends", () => {
    assert.strictEqual(
      summaryLine("uploading", 12 * 1024 * 1024, 4000),
      "uploading 12 MiB in 4.0 s (3 MiB/s)",
    );
    assert.strictEqual(summaryLine("downloading", 0, 0), "downloading 0 B in 0.0 s");
  });

  it.effect("exports by waiting for the copy, then saving its archive", () =>
    Effect.gen(function* () {
      const { fs, at } = yield* scratch;
      const out = at("world.tar.zst");
      const fake = node(({ method, path }) => {
        if (method === "POST" && path === `/v1/volumes/${VOLUME}/backups?kind=export`) {
          return { status: 202, json: { operationId: OPERATION, backupId: BACKUP } };
        }
        if (path === `/v1/operations/${OPERATION}`) return operationAt(OPERATION, "done");
        if (path === ARCHIVE) {
          return { status: 200, chunks: CHUNKS };
        }
        return undefined;
      });
      const ran = yield* alloco(["volume", "export", VOLUME, "-o", out, "--json"], fake);
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const written = yield* fs.readFileString(out);
      assert.strictEqual(written, "tar-head|tar-body|tar-end");
      const printed = yield* parsed(ran.out.join("\n"));
      assert.deepInclude(printed, {
        ok: true,
        volumeId: VOLUME,
        operationId: OPERATION,
        backupId: BACKUP,
        path: out,
        bytes: 25,
      });
      assert.nestedPropertyVal(printed, "operation.state", "done");
      const sent = fake.sent.length;
      const started = yield* alloco(["volume", "export", VOLUME, "-o", out, "--no-wait"], fake);
      assert.strictEqual(started.code, EXIT.ok);
      assert.deepStrictEqual(started.out, [
        `copying into ${BACKUP}; started ${OPERATION}; follow it with: alloco operation wait ${OPERATION}`,
        `then download it with: alloco backup download ${BACKUP} --out ${out}`,
      ]);
      assert.strictEqual(fake.sent.length, sent + 1, "the copy starts, nothing is read");
    }),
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
    Effect.gen(function* () {
      const local = yield* archive("world.tar.zst");
      const fake = importing(accepted);
      const ran = yield* alloco(
        ["volume", "import", VOLUME, local, "--replace", "--keep-stopped"],
        fake,
      );
      assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
      const [upload, restore] = fake.sent;
      assert.strictEqual(fake.headers[0]?.["x-upload-length"], "10");
      assert.deepStrictEqual(upload?.body, encoder.encode("0123456789"));
      assert.deepStrictEqual(restore?.body, { keepStopped: true });
      assert.deepStrictEqual(ran.out, [`imported ${local} into ${VOLUME} (${OPERATION})`]);
    }),
  );

  it.effect("names the kept upload when its restore is refused", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.tar");
      const fake = importing({
        status: 409,
        json: {
          type: "https://alloco.dev/problems/conflict",
          title: "Conflict",
          status: 409,
          code: "volume_in_use",
          detail: "The servers using this volume changed. Try again.",
        },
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
  );

  it.effect("names the kept upload when the restore it waits on fails", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.tar");
      const error = `backup ${BACKUP} was refused: a/../b: ".." is refused`;
      const fake = importing(accepted, operationAt(OPERATION, "failed", { error }));
      const command = ["volume", "import", VOLUME, local, "--replace"];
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
  );

  it.effect("reports an import the node refused as too large", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.tar");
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
  );

  it.effect("refuses an import without --replace before sending anything", () =>
    Effect.gen(function* () {
      const local = yield* archive("world.tar");
      const fake = node(() => undefined);
      const ran = yield* alloco(["volume", "import", VOLUME, local], fake);
      assert.strictEqual(ran.code, EXIT.invalid);
      assert.include(ran.err.join("\n"), "pass --replace");
      assert.deepStrictEqual(fake.sent, []);
    }),
  );
});
