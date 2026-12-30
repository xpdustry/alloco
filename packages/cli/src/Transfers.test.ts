/** Files and archives to and from a server's volumes. */
import * as BunServices from "@effect/platform-bun/BunServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";

import { EXIT } from "./CliErrors.ts";
import { alloco, type Answer, node, OPERATION, operationAt, parsed, UNIT } from "./TestApi.ts";

const VOLUME = "vol_01m83gn9e8ef7bz15dxksj99sv";
const BACKUP = "bak_01m83gn9e8ef7bz15dxksj99sv";
const UPLOAD = "upl_01m83gn9e8ef7bz15dxksj99sv";
const bytes = (text: string) => new TextEncoder().encode(text);
const DENIED: Answer = {
  status: 403,
  json: { type: "about:blank", title: "Permission denied", status: 403 },
};
const ACCEPTED = { operationId: OPERATION, backupId: BACKUP };

const inFolder = Effect.fn("inFolder")(
  function* <A, E, R>(use: (folder: string, fs: FileSystem.FileSystem) => Effect.Effect<A, E, R>) {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-transfers-" });
    return yield* use(folder, fs);
  },
  Effect.scoped,
  Effect.provide(BunServices.layer),
);

/** A node that answers by the end of the path, an operation as `ends`. */
const transferring = (answers: Readonly<Record<string, Answer>>, ends = "done") =>
  node(({ path }) => {
    if (path.startsWith("/api/operations/")) return operationAt(OPERATION, ends);
    return Object.entries(answers).find(([end]) => path.split("?")[0]?.endsWith(end))?.[1];
  });

const ARCHIVE = { status: 200, chunks: [bytes("ab"), bytes("cd")] };

describe("downloads", () => {
  it.live(
    "save an export once its copy is done, and nothing of one that failed or was refused",
    () =>
      inFolder((folder, fs) =>
        Effect.gen(function* () {
          const out = `${folder}/v.tar.zst`;
          const argv = ["volume", "export", VOLUME, "--out", out];
          const backups = { "/backups": { status: 202, json: ACCEPTED } };
          const ran = yield* alloco(argv, transferring({ ...backups, "/archive": ARCHIVE }));
          assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
          const saved = yield* fs.readFileString(out);
          assert.strictEqual(saved, "abcd");
          yield* fs.remove(out);
          const failed = yield* alloco(
            argv,
            transferring({ ...backups, "/archive": ARCHIVE }, "failed"),
          );
          assert.strictEqual(failed.code, EXIT.operationFailed);
          const refused = yield* alloco(argv, transferring({ ...backups, "/archive": DENIED }));
          assert.strictEqual(refused.code, EXIT.denied);
          const isLeft = yield* fs.exists(out);
          assert.isFalse(isLeft);
        }),
      ),
  );

  it.effect("leave no partial file of one cut short", () =>
    inFolder((folder, fs) =>
      Effect.gen(function* () {
        const out = `${folder}/a`;
        const argv = ["file", "download", UNIT, "/a", "--out", out];
        const fake = transferring({ "/files/download": { ...ARCHIVE, isCut: true } });
        const ran = yield* alloco(argv, fake);
        assert.strictEqual(ran.code, EXIT.failed);
        assert.include(ran.err[0], `the download to ${out} failed`);
        const isLeft = yield* fs.exists(out);
        assert.isFalse(isLeft);
      }),
    ),
  );

  it.effect("pass bytes on to stdout with - and add nothing", () =>
    Effect.gen(function* () {
      const fake = transferring({ "/files/download": ARCHIVE });
      const ran = yield* alloco(["file", "download", UNIT, "/a", "--out", "-"], fake);
      assert.deepStrictEqual([ran.stdout, ran.out], [ARCHIVE.chunks, []]);
      assert.include(ran.sent[0]?.path, "path=%2Fa");
    }),
  );
});

describe("volume import", () => {
  it.effect("asks for --replace before it sends anything", () =>
    Effect.gen(function* () {
      const ran = yield* alloco(["volume", "import", VOLUME, "a.tar"], transferring({}));
      assert.deepStrictEqual([ran.code, ran.sent.length], [EXIT.invalid, 0]);
      assert.include(ran.err[0], "--replace");
    }),
  );

  it.live("uploads the archive with its length and restores from it, or names what it kept", () =>
    inFolder((folder, fs) =>
      Effect.gen(function* () {
        const file = `${folder}/a.tar`;
        yield* fs.writeFileString(file, "archive");
        const argv = ["volume", "import", VOLUME, file, "--replace", "--keep-stopped"];
        const uploads = { "/uploads": { status: 201, json: { id: BACKUP } } };
        const restore = { "/restore": { status: 202, json: { operationId: OPERATION } } };
        const fake = transferring({ ...uploads, ...restore });
        const ran = yield* alloco(argv, fake);
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        assert.strictEqual(fake.headers[0]?.["x-upload-length"], "7");
        assert.deepStrictEqual(ran.sent[0]?.body, bytes("archive"));
        assert.deepStrictEqual(ran.sent[1]?.body, { keepStopped: true });
        const failed = yield* alloco(argv, transferring({ ...uploads, "/restore": DENIED }));
        assert.strictEqual(failed.code, EXIT.denied);
        assert.include(failed.err[0], `uploaded as ${BACKUP}`);
      }),
    ),
  );
});

describe("file upload", () => {
  const upload = (offset: number) => ({
    status: 200,
    json: {
      id: UPLOAD,
      path: "/a",
      offset,
      totalBytes: 5,
      chunkBytes: 2,
      expiresAt: "2026-12-06T12:00:00.000Z",
    },
  });
  const uploading = (chunk?: Answer) => {
    let offset = 0;
    return node(({ method, path, body }) => {
      if (path.startsWith("/api/operations/")) return operationAt(OPERATION, "done");
      if (method === "DELETE") return { status: 204 };
      if (path.endsWith("/complete")) return { status: 202, json: { operationId: OPERATION } };
      if (method === "PUT") offset += body instanceof Uint8Array ? body.length : 0;
      if (method === "PUT") return chunk ?? upload(offset);
      return { ...upload(offset), status: 201 };
    });
  };

  it.live("sends chunks of the size the node asks for, and gives up one it refuses", () =>
    inFolder((folder, fs) =>
      Effect.gen(function* () {
        const file = `${folder}/a`;
        yield* fs.writeFileString(file, "abcde");
        const argv = ["file", "upload", UNIT, "/a", file, "--version", "new"];
        const ran = yield* alloco(argv, uploading());
        assert.strictEqual(ran.code, EXIT.ok, ran.err.join("\n"));
        assert.deepStrictEqual(ran.sent[0]?.body, { path: "/a", totalBytes: 5, ifMatch: null });
        const chunks = ran.sent.filter(({ method }) => method === "PUT");
        assert.deepStrictEqual(
          chunks.map(({ body }) => body),
          [bytes("ab"), bytes("cd"), bytes("e")],
        );
        const refused = yield* alloco(argv, uploading(DENIED));
        assert.strictEqual(refused.code, EXIT.denied);
        assert.strictEqual(refused.sent.at(-1)?.method, "DELETE");
      }),
    ),
  );

  it.live("gives up a file that shrinks while it is sent", () =>
    inFolder((folder, fs) =>
      Effect.gen(function* () {
        const file = `${folder}/a`;
        yield* fs.writeFileString(file, "abcde");
        const slow = { ...upload(2), delay: "200 millis" } as const;
        const fake = node(({ method }) => {
          if (method === "DELETE") return { status: 204 };
          return method === "PUT" ? slow : { ...upload(0), status: 201 };
        });
        const argv = ["file", "upload", UNIT, "/a", file, "--version", "new"];
        const running = yield* Effect.forkChild(alloco(argv, fake));
        yield* Effect.sync(() => fake.sent.length).pipe(
          Effect.repeat({ until: (sent) => sent === 2 }),
        );
        yield* fs.writeFileString(file, "abc");
        const ran = yield* Fiber.join(running);
        assert.strictEqual(ran.code, EXIT.failed);
        assert.include(ran.err[0], "changed while uploading");
        const methods = ran.sent.map(({ method }) => method);
        assert.deepStrictEqual(methods, ["POST", "PUT", "DELETE"]);
      }),
    ),
  );
});

describe("file read and write", () => {
  it.effect("write sends the version it replaces, or creates only", () =>
    Effect.gen(function* () {
      const write = Effect.fn("write")(function* (version: string) {
        const fake = node(() => ({ status: 200, json: { version: '"2"' } }));
        const argv = ["file", "write", UNIT, "/a", "-", "--version", version, "--json"];
        const ran = yield* alloco(argv, fake, { stdin: "x\r\n" });
        assert.deepStrictEqual(ran.sent[0]?.body, bytes("x\r\n"));
        const answered = yield* parsed(ran.out[0]);
        assert.deepInclude(answered, { version: '"2"' });
        return [fake.headers[0]?.["if-match"], ran.sent[0]?.path.includes("createOnly=true")];
      });
      const replaced = yield* write('"1"');
      assert.deepStrictEqual(replaced, ['"1"', false]);
      const created = yield* write("new");
      assert.deepStrictEqual(created, [undefined, true]);
    }),
  );
});
