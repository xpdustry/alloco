import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeProcess from "node:process";

import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { type Destination } from "./BackupDestination.ts";
import * as Prune from "./BackupRetentionPruner.ts";
import { BackupStore, layer, layerWith } from "./BackupStore.ts";
import * as S3Reach from "./S3Reach.ts";
import * as S3Store from "./S3Store.ts";
import { CREDENTIALS, s3, type Stub, stubServer, stubServerWith } from "./TestS3.ts";

const encoder = new TextEncoder();

// The stub buckets listen on 127.0.0.1, the wall production keeps S3 endpoints off.
const store = layerWith(undefined, S3Reach.anywhere).pipe(Layer.provide(Client.layer));
const tempRoot = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-backups-" }),
).pipe(Effect.provide(BunFileSystem.layer));

const readText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

const listDir = (path: string) => Effect.promise(() => NodeFSP.readdir(path));

const local = (root: string): Destination => ({ kind: "local", root });

describe("LocalStore", () => {
  it.effect("sweeps what a put killed mid-way staged, never what a live put writes", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      const moduleUrl = new URL("./LocalStore.ts", import.meta.url).href;
      // However long the child takes to load and kill itself: the row's own timeout is the bound.
      const signal = yield* Effect.callback<string | null | undefined>((resume) => {
        const child = NodeChildProcess.execFile(
          NodeProcess.execPath,
          [
            "--input-type=module",
            "--eval",
            `
                  import * as Effect from "effect/Effect";
                  import * as Stream from "effect/Stream";
                  const { put } = await import(process.argv[1]);
                  const interrupted = Stream.succeed(Buffer.from("partial")).pipe(
                    Stream.concat(Stream.fromEffect(Effect.sync(() => process.kill(process.pid, "SIGKILL")))),
                  );
                  await Effect.runPromise(put(process.argv[2], "vol_a/bak_1.tar", interrupted));
                `,
            moduleUrl,
            root,
          ],
          (error) => resume(Effect.succeed(error?.signal)),
        );
        return Effect.sync(() => child.kill("SIGTERM"));
      });
      assert.strictEqual(signal, "SIGKILL");
      const listed = yield* backups.list(local(root));
      assert.deepStrictEqual(listed, []);
      const staged = yield* listDir(`${root}/vol_a`);
      assert.lengthOf(staged, 1);
      const partial = yield* Effect.promise(() =>
        NodeFSP.readFile(`${root}/vol_a/${staged[0]}`, "utf8"),
      );
      assert.strictEqual(partial, "partial");
      // A put of this process still writing its key keeps its temporary through a sweep.
      const writing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const held = Stream.succeed(encoder.encode("in flight")).pipe(
        Stream.concat(
          Stream.fromEffectDrain(
            Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ),
        ),
      );
      const live = yield* Effect.forkChild(backups.put(local(root), "vol_b/bak_2.tar", held));
      yield* Deferred.await(writing);
      const swept = yield* backups.sweepStaging(local(root), () => false);
      assert.deepStrictEqual(swept, ["vol_a/bak_1.tar"]);
      const entries = yield* listDir(`${root}/vol_a`);
      assert.deepStrictEqual(entries, []);
      const entries2 = yield* listDir(`${root}/vol_b`);
      assert.lengthOf(entries2, 1);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(live);
      const entries3 = yield* listDir(`${root}/vol_b`);
      assert.deepStrictEqual(entries3, ["bak_2.tar"]);
      const swept2 = yield* backups.sweepStaging(local(root), () => false);
      assert.deepStrictEqual(swept2, []);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("writes, reads back, lists and removes an object", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      const body = encoder.encode("volume contents");
      const written = yield* backups.put(local(root), "vol_a/bak_1.tar", body, sha256Hex(body));
      assert.deepStrictEqual(written, { bytes: body.length, sha256: sha256Hex(body) });
      const contents = yield* readText(backups.get(local(root), "vol_a/bak_1.tar"));
      assert.strictEqual(contents, "volume contents");
      const head = yield* backups.head(local(root), "vol_a/bak_1.tar");
      assert.deepStrictEqual(Option.getOrNull(head), {
        key: "vol_a/bak_1.tar",
        bytes: body.length,
      });
      yield* backups.verify(local(root), "vol_a/bak_1.tar", written);
      const listed = yield* backups.list(local(root), "vol_a/");
      assert.deepStrictEqual(listed, [{ key: "vol_a/bak_1.tar", bytes: body.length }]);
      yield* backups.remove(local(root), "vol_a/bak_1.tar");
      yield* backups.remove(local(root), "vol_a/bak_1.tar");
      const gone = yield* backups.head(local(root), "vol_a/bak_1.tar");
      assert.isTrue(Option.isNone(gone));
      const missing = yield* backups
        .get(local(root), "vol_a/bak_1.tar")
        .pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(missing._tag, "BackupNotFound");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("leaves nothing behind when the streamed SHA-256 does not match", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      const failure = yield* Effect.flip(
        backups.put(
          local(root),
          "vol_a/bak_2.tar",
          encoder.encode("torn"),
          sha256Hex(new Uint8Array(1)),
        ),
      );
      assert.strictEqual(failure._tag, "BackupCorrupt");
      const left = yield* listDir(`${root}/vol_a`);
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("names a failed write by its key, never the descriptor path it went through", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      // A directory where the archive lands: its rename fails for root too, naming both paths.
      yield* Effect.promise(() =>
        NodeFSP.mkdir(`${root}/vol_1/bak_1.tar/held`, { recursive: true }),
      );
      const failure = yield* Effect.flip(
        backups.put(local(root), "vol_1/bak_1.tar", encoder.encode("x")),
      );
      assert.strictEqual(failure._tag, "BackupStoreError");
      assert.include(failure.message, "vol_1/bak_1.tar");
      assert.include(failure.message, "EISDIR");
      assert.notInclude(failure.message, "/proc/self/fd");
      assert.notInclude(failure.message, ".tmp");
      const left = yield* Effect.promise(() => NodeFSP.readdir(`${root}/vol_1`));
      assert.deepStrictEqual(left, ["bak_1.tar"]);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("refuses keys that leave the root, and symlinks below it", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const outside = yield* tempRoot;
      const backups = yield* BackupStore;
      const body = encoder.encode("x");
      const refusals = yield* Effect.forEach(
        ["../escape.tar", "/etc/passwd", "a/../../b", "a//b", "./a", "", "a/.."],
        (key) =>
          backups.put(local(root), key, body).pipe(
            Effect.flip,
            Effect.map((error) => error._tag),
          ),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(Arr.dedupe(refusals), ["BackupDestinationInvalid"]);
      yield* Effect.promise(() => NodeFSP.symlink(outside, `${root}/link`));
      const through = yield* Effect.flip(backups.put(local(root), "link/bak.tar", body));
      assert.strictEqual(through._tag, "BackupDestinationInvalid");
      assert.include(through.message, `${root}/link`);
      assert.notInclude(through.message, "/proc/self/fd");
      const leaked = yield* listDir(outside);
      assert.deepStrictEqual(leaked, []);
      yield* Effect.promise(() => NodeFSP.symlink(`${outside}/target`, `${root}/planted.tar`));
      const planted = yield* backups
        .get(local(root), "planted.tar")
        .pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(planted._tag, "BackupStoreError");
      assert.notInclude(planted.message, "/proc/self/fd");
      yield* Effect.promise(() => NodeFSP.mkdir(`${root}/dir.tar`));
      const directory = yield* backups
        .get(local(root), "dir.tar")
        .pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(directory._tag, "BackupDestinationInvalid");
      const relative = yield* Effect.flip(backups.put(local("relative/root"), "a.tar", body));
      assert.strictEqual(relative._tag, "BackupDestinationInvalid");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("never reaches through a directory swapped for a symlink", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const outside = yield* tempRoot;
      const backups = yield* BackupStore;
      yield* backups.put(local(root), "vol_a/bak.tar", encoder.encode("inside"));
      yield* Effect.promise(() => NodeFSP.writeFile(`${outside}/bak.tar`, "outside"));
      yield* Effect.promise(() => NodeFSP.rm(`${root}/vol_a`, { recursive: true }));
      yield* Effect.promise(() => NodeFSP.symlink(outside, `${root}/vol_a`));
      const read = yield* backups
        .get(local(root), "vol_a/bak.tar")
        .pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(read._tag, "BackupDestinationInvalid");
      const headed = yield* Effect.flip(backups.head(local(root), "vol_a/bak.tar"));
      assert.strictEqual(headed._tag, "BackupDestinationInvalid");
      const removed = yield* Effect.flip(backups.remove(local(root), "vol_a/bak.tar"));
      assert.strictEqual(removed._tag, "BackupDestinationInvalid");
      const listed = yield* backups.list(local(root));
      assert.deepStrictEqual(listed, []);
      const kept = yield* listDir(outside);
      assert.deepStrictEqual(kept, ["bak.tar"]);
      const linkedRoot = `${root}/linked-root`;
      yield* Effect.promise(() => NodeFSP.symlink(outside, linkedRoot));
      const rooted = yield* Effect.flip(backups.head(local(linkedRoot), "bak.tar"));
      assert.strictEqual(rooted._tag, "BackupDestinationInvalid");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("follows a file from before it exists to the end its writer says it has", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      const destination = { kind: "local", root } as const;
      const looked = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const whole = yield* Deferred.make<void>();
      const part = new Uint8Array(S3Store.PART_BYTES).fill(1);
      const rest = encoder.encode("and less than another part");
      let read = 0;
      const reading = yield* backups
        .follow(
          destination,
          "a.tar",
          Deferred.succeed(looked, undefined).pipe(Effect.andThen(Deferred.await(finished))),
        )
        .pipe(
          Stream.tap((chunk) => {
            read += chunk.length;
            return read === part.length ? Deferred.succeed(whole, undefined) : Effect.void;
          }),
          Stream.runDrain,
          Effect.forkChild,
        );
      yield* Deferred.await(looked);
      yield* Effect.promise(() => NodeFSP.writeFile(`${root}/a.tar`, part));
      yield* Effect.promise(() => NodeFSP.appendFile(`${root}/a.tar`, rest));
      yield* Deferred.await(whole);
      // The rest might still grow into a part.
      assert.strictEqual(read, part.length);
      assert.isUndefined(reading.pollUnsafe());
      yield* Deferred.succeed(finished, undefined);
      yield* Fiber.join(reading);
      assert.strictEqual(read, part.length + rest.length);
      const missing = yield* backups
        .follow(destination, "b.tar", Effect.void)
        .pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(missing._tag, "BackupNotFound");
      const cut = yield* backups.follow(destination, "a.tar", Effect.void).pipe(
        Stream.tap(() => Effect.promise(() => NodeFSP.truncate(`${root}/a.tar`, 0))),
        Stream.runDrain,
        Effect.flip,
      );
      assert.include(cut.message, "cut short");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("finds an object changed after it was written", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      const written = yield* backups.put(local(root), "bak.tar", encoder.encode("original"));
      yield* Effect.promise(() => NodeFSP.writeFile(`${root}/bak.tar`, "tampered"));
      const failure = yield* Effect.flip(backups.verify(local(root), "bak.tar", written));
      assert.strictEqual(failure._tag, "BackupCorrupt");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("lists many sibling directories without accumulating open descriptors", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore;
      const count = 80;
      yield* Effect.forEach(
        Arr.range(0, count - 1),
        (index) => {
          const dir = `vol_${String(index).padStart(3, "0")}`;
          return Effect.promise(() =>
            NodeFSP.mkdir(`${root}/${dir}`).then(() =>
              NodeFSP.writeFile(`${root}/${dir}/bak.tar`, "x"),
            ),
          );
        },
        { concurrency: 1, discard: true },
      );
      const listed = yield* backups.list(local(root));
      assert.strictEqual(listed.length, count);
      assert.strictEqual(listed[0]?.key, "vol_000/bak.tar");
      assert.strictEqual(listed.at(-1)?.key, "vol_079/bak.tar");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});

/** A three-part upload of `vol_a/bak_1.tar` to `destination`, held open past its first part until `finish`. */
const heldUpload = Effect.fn("BackupStoreTest.heldUpload")(function* (
  stub: Stub,
  destination: Destination = s3(stub),
) {
  const backups = yield* BackupStore;
  const chunk = new Uint8Array(1024 * 1024).fill(3);
  // A part goes out once the next one is whole.
  const first = Arr.makeBy((2 * S3Store.PART_BYTES) / chunk.length, () => chunk);
  const parted = yield* Deferred.make<void>();
  const finish = yield* Deferred.make<void>();
  const held = Stream.fromIterable(first).pipe(
    Stream.concat(Stream.succeed(chunk)),
    Stream.concat(
      Stream.fromEffectDrain(
        Deferred.succeed(parted, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      ),
    ),
  );
  const live = yield* Effect.forkChild(backups.put(destination, "vol_a/bak_1.tar", held));
  yield* Deferred.await(parted);
  yield* backups.head(destination, "another.tar").pipe(
    Effect.repeat({
      until: () => Arr.some([...stub.uploads.values()], ({ parts }) => parts.size > 0),
    }),
  );
  return { live, finish: Deferred.succeed(finish, undefined) };
});

describe("S3Store", () => {
  it.effect("keeps the same object name separate for nodes using different prefixes", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const fromA = s3(stub);
      const fromB = s3(stub, { prefix: "node-b" });
      yield* backups.put(fromA, "vol_a/bak_1.tar", encoder.encode("first node"));
      yield* backups.put(fromB, "vol_a/bak_1.tar", encoder.encode("second node"));
      yield* backups.remove(fromA, "vol_a/bak_1.tar");
      const listed = yield* backups.list(fromA);
      assert.deepStrictEqual(listed, []);
      const text = yield* readText(backups.get(fromB, "vol_a/bak_1.tar"));
      assert.strictEqual(text, "second node");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("round-trips a small object through a signed PUT", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const body = encoder.encode("small archive");
      const written = yield* backups.put(s3(stub), "vol_a/bak_1.tar", body, sha256Hex(body));
      assert.strictEqual(written.sha256, sha256Hex(body));
      assert.deepStrictEqual([...stub.objects.keys()], ["node-a/vol_a/bak_1.tar"]);
      const contents = yield* readText(backups.get(s3(stub), "vol_a/bak_1.tar"));
      assert.strictEqual(contents, "small archive");
      yield* backups.verify(s3(stub), "vol_a/bak_1.tar", written);
      const listed = yield* backups.list(s3(stub), "vol_a/");
      assert.deepStrictEqual(listed, [{ key: "vol_a/bak_1.tar", bytes: body.length }]);
      const head = yield* backups.head(s3(stub), "vol_a/bak_1.tar");
      assert.match(written.etag ?? "", /^"[0-9a-f]{32}"$/u);
      assert.deepStrictEqual(Option.getOrNull(head), {
        key: "vol_a/bak_1.tar",
        bytes: body.length,
        etag: written.etag ?? "",
      });
      yield* backups.remove(s3(stub), "vol_a/bak_1.tar");
      assert.strictEqual(stub.objects.size, 0);
      const missing = yield* backups
        .get(s3(stub), "vol_a/bak_1.tar")
        .pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(missing._tag, "BackupNotFound");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("streams a body larger than one part as a multipart upload", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const chunk = new Uint8Array(1024 * 1024).fill(7);
      const parts = Math.ceil(S3Store.PART_BYTES / chunk.length) + 1;
      const body = Stream.fromIterable(Arr.makeBy(parts, () => chunk));
      const written = yield* backups.put(s3(stub), "big.tar", body);
      assert.strictEqual(written.bytes, parts * chunk.length);
      // The parts go out side by side and arrive in any order.
      const seen = Arr.map(stub.requests, (line) => line.replace(/uploadId=[^&]+/u, "uploadId=*"));
      assert.deepStrictEqual(
        [...seen.slice(0, 1), ...seen.slice(1, 3).toSorted(), ...seen.slice(3)],
        [
          "POST node-a/big.tar?uploads=",
          "PUT node-a/big.tar?partNumber=1&uploadId=*",
          "PUT node-a/big.tar?partNumber=2&uploadId=*",
          "POST node-a/big.tar?uploadId=*",
        ],
      );
      yield* backups.verify(s3(stub), "big.tar", written);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("verifies an upload with one HEAD, never downloading it again", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const chunk = new Uint8Array(1024 * 1024).fill(5);
      const parts = Math.ceil(S3Store.PART_BYTES / chunk.length) + 1;
      const written = yield* backups.put(
        s3(stub),
        "vol_a/bak_1.tar.zst",
        Stream.fromIterable(Arr.makeBy(parts, () => chunk)),
      );
      assert.match(written.etag ?? "", /^"[0-9a-f]{32}-2"$/u);
      stub.requests.length = 0;
      yield* backups.verify(s3(stub), "vol_a/bak_1.tar.zst", written);
      assert.deepStrictEqual(stub.requests, ["HEAD node-a/vol_a/bak_1.tar.zst"]);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("verifies a multipart upload however the store quoted its completed ETag", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const chunk = new Uint8Array(1024 * 1024).fill(3);
      const parts = Math.ceil(S3Store.PART_BYTES / chunk.length) + 1;
      for (const tag of ["decimal", "hex", "bare"] as const) {
        stub.completed.tag = tag;
        const key = `vol_a/bak_${tag}.tar.zst`;
        const written = yield* backups.put(
          s3(stub),
          key,
          Stream.fromIterable(Arr.makeBy(parts, () => chunk)),
        );
        assert.match(
          written.etag ?? "",
          tag === "bare" ? /^[0-9a-f]{32}-2$/u : /^"[0-9a-f]{32}-2"$/u,
        );
        yield* backups.verify(s3(stub), key, written);
      }
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("finds an S3 object replaced, cut short or gone after it was written", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const key = "vol_a/bak_1.tar.zst";
      const written = yield* backups.put(s3(stub), key, encoder.encode("original"));
      const failureWith = (bytes: Uint8Array | undefined) => {
        if (bytes === undefined) stub.objects.delete(`node-a/${key}`);
        else stub.objects.set(`node-a/${key}`, bytes);
        return Effect.flip(backups.verify(s3(stub), key, written));
      };
      const replaced = yield* failureWith(encoder.encode("tampered"));
      assert.strictEqual(replaced._tag, "BackupCorrupt");
      assert.include(replaced.message, "8 bytes");
      const short = yield* failureWith(encoder.encode("orig"));
      assert.strictEqual(short._tag, "BackupCorrupt");
      const gone = yield* failureWith(undefined);
      assert.strictEqual(gone._tag, "BackupNotFound");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("aborts only an upload this node owns that no upload could still be running", () =>
    Effect.gen(function* () {
      const day = 24 * 60 * 60 * 1000;
      yield* TestClock.setTime(10 * day);
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const { live, finish } = yield* heldUpload(stub);
      const old = 7 * day;
      const upload = (key: string, initiated: number) => ({ key, initiated, parts: new Map() });
      // A crashed process of this node began one three days ago; one began just now may be
      // another process's; one this node has no record of, another node's on the same prefix;
      // then one under a nested prefix, and one of another node's prefix.
      stub.uploads.set("crashed", upload("node-a/vol_a/bak_9.tar", old));
      stub.uploads.set("recent", upload("node-a/vol_a/bak_8.tar", 10 * day));
      stub.uploads.set("unknown", upload("node-a/vol_a/bak_7.tar", old));
      stub.uploads.set("nested", upload("node-a/offsite/vol_a/bak_9.tar", old));
      stub.uploads.set("theirs", upload("node-b/vol_a/bak_9.tar", old));
      const owned = new Set(["vol_a/bak_1.tar", "vol_a/bak_9.tar", "vol_a/bak_8.tar"]);
      const swept = yield* backups.sweepStaging(s3(stub), (key) => owned.has(key));
      assert.deepStrictEqual(swept, ["vol_a/bak_9.tar"]);
      assert.deepStrictEqual(Arr.map([...stub.uploads.values()], (found) => found.key).toSorted(), [
        "node-a/offsite/vol_a/bak_9.tar",
        "node-a/vol_a/bak_1.tar",
        "node-a/vol_a/bak_7.tar",
        "node-a/vol_a/bak_8.tar",
        "node-b/vol_a/bak_9.tar",
      ]);
      yield* finish;
      const written = yield* Fiber.join(live);
      yield* backups.verify(s3(stub), "vol_a/bak_1.tar", written);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect(
    "spares an upload this process still writes, however long ago the bucket says it began",
    () =>
      Effect.gen(function* () {
        const day = 24 * 60 * 60 * 1000;
        yield* TestClock.setTime(10 * day);
        const stub = yield* stubServer;
        const backups = yield* BackupStore;
        const { live, finish } = yield* heldUpload(stub);
        // The bucket's clock runs days behind this node's (or the node's was set forward): the
        // upload under way reads as begun long before any upload may still run.
        for (const [id, upload] of stub.uploads) {
          stub.uploads.set(id, { ...upload, initiated: 3 * day });
        }
        const swept = yield* backups.sweepStaging(s3(stub), () => true);
        assert.deepStrictEqual(swept, [], "the sweep aborted an upload this process still writes");
        yield* finish;
        const written = yield* Fiber.join(live);
        yield* backups.verify(s3(stub), "vol_a/bak_1.tar", written);
      }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("never aborts an upload the bucket lists without saying when it began", () =>
    Effect.gen(function* () {
      const day = 24 * 60 * 60 * 1000;
      yield* TestClock.setTime(10 * day);
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      stub.uploads.set("undated", { key: "node-a/vol_a/bak_9.tar", parts: new Map() });
      const swept = yield* backups.sweepStaging(s3(stub), () => true);
      assert.deepStrictEqual(swept, []);
      assert.deepStrictEqual([...stub.uploads.keys()], ["undated"]);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("spares a live upload under a prefix an enclosing destination sweeps", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      // Two policies on one bucket, one at its root and one under "offsite", each with a backup
      // of the same volume: the root's sweep reads the nested upload as "offsite/vol_a/…".
      const inner = s3(stub, { prefix: "offsite" });
      const outer = s3(stub, { prefix: "" });
      const { live, finish } = yield* heldUpload(stub, inner);
      const swept = yield* backups.sweepStaging(outer, (key) => key === "vol_a/bak_1.tar");
      assert.deepStrictEqual(swept, [], "the outer sweep aborted the inner destination's upload");
      yield* finish;
      const written = yield* Fiber.join(live).pipe(Effect.result);
      assert.isTrue(written._tag === "Success", "the live upload failed");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect(
    "says an upload aborted under a live put was aborted, not that the bucket is gone",
    () =>
      Effect.gen(function* () {
        const received = yield* Deferred.make<void>();
        const stub = yield* stubServerWith((call, answer) =>
          Effect.tap(answer, () =>
            call.method === "PUT" ? Deferred.succeed(received, undefined) : Effect.void,
          ),
        );
        const { live, finish } = yield* heldUpload(stub);
        yield* Deferred.await(received);
        // Something outside alloco (a lifecycle rule, a person) aborts it.
        stub.uploads.clear();
        yield* finish;
        const failed = yield* Fiber.join(live).pipe(Effect.flip);
        assert.strictEqual(
          failed.message,
          "backup store put vol_a/bak_1.tar: the multipart upload was aborted before it finished",
        );
      }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("fails on a bad signature or a missing bucket, writing nothing", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore;
      const forged = s3(stub, {
        credentials: { ...CREDENTIALS, secretAccessKey: Redacted.make("wrong") },
      });
      const refused = yield* Effect.flip(backups.put(forged, "a.tar", encoder.encode("x")));
      assert.strictEqual(refused._tag, "BackupStoreError");
      const noBucket = yield* Effect.flip(
        backups.put(s3(stub, { bucket: "elsewhere" }), "a.tar", encoder.encode("x")),
      );
      assert.include(noBucket.message, "bucket does not exist");
      const escape = yield* Effect.flip(backups.put(s3(stub), "../a.tar", encoder.encode("x")));
      assert.strictEqual(escape._tag, "BackupDestinationInvalid");
      assert.strictEqual(stub.objects.size, 0);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});

/** A bucket endpoint on 127.0.0.1 that answers every request with `reply`, however it misbehaves. */
const hostileServer = (
  reply: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        request.resume();
        request.on("end", () => reply(request, response));
      });
      server.listen({ host: "127.0.0.1", port: 0 }, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  ).pipe(
    Effect.map((server) => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      return s3({ endpoint: `http://127.0.0.1:${port}/` });
    }),
  );

const bounded = layerWith(
  {
    requestTimeout: Duration.millis(300),
    attempts: 3,
    retryDelay: Duration.millis(1),
    idleTimeout: Duration.millis(300),
    maxErrorBytes: 100,
    maxXmlBytes: 1000,
  },
  S3Reach.anywhere,
).pipe(Layer.provide(Client.layer));

describe("S3Store bounds", () => {
  it.live("fails a request the bucket never answers", () =>
    Effect.gen(function* () {
      let asked = 0;
      const destination = yield* hostileServer(() => {
        asked += 1;
      });
      const backups = yield* BackupStore;
      const failure = yield* Effect.flip(backups.head(destination, "a.tar"));
      assert.strictEqual(failure._tag, "BackupStoreError");
      assert.include(failure.message, "did not answer");
      // However many attempts are allowed: a silent bucket gets two.
      assert.strictEqual(asked, 2);
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );

  it.live("fails a download that stalls mid-body instead of ending it short", () =>
    Effect.gen(function* () {
      const destination = yield* hostileServer((_, response) => {
        response.writeHead(200, { "content-length": "100" });
        response.write("partial");
      });
      const backups = yield* BackupStore;
      const failure = yield* backups.get(destination, "a.tar").pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(failure._tag, "BackupStoreError");
      assert.include(failure.message, "stalled");
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );

  it.live("refuses an oversized listing and keeps only the head of an error body", () =>
    Effect.gen(function* () {
      const listing = yield* hostileServer((_, response) => {
        response.writeHead(200);
        response.end(`<ListBucketResult>${"x".repeat(5000)}</ListBucketResult>`);
      });
      const backups = yield* BackupStore;
      const tooBig = yield* Effect.flip(backups.list(listing));
      assert.include(tooBig.message, "larger than 1000 bytes");
      const erroring = yield* hostileServer((_, response) => {
        response.writeHead(500);
        response.end("E".repeat(1024 * 1024));
      });
      const failure = yield* Effect.flip(backups.remove(erroring, "a.tar"));
      assert.strictEqual(failure._tag, "BackupStoreError");
      assert.isTrue(failure._tag === "BackupStoreError" && failure.detail === "HTTP 500");
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );
});

describe("S3Store answers cut short", () => {
  const page = (inside: string, end = "</ListBucketResult>") =>
    `<ListBucketResult>${inside}<Contents><Key>node-a/a.tar</Key><Size>1</Size></Contents>${end}`;

  it.live.each([
    ["without its end", page("", "")],
    ["inside an entry", "<ListBucketResult><Contents><Key>node-a/a.tar</Key>"],
    ["with nothing", ""],
    [
      "that leads back to itself",
      page("<IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken>"),
    ],
    ["that says it goes on, but not where", page("<IsTruncated>true</IsTruncated>")],
    ["that is another page altogether", "<html><body>Welcome</body></html>"],
  ])("never takes a listing %s for all there is", ([, body]) =>
    Effect.gen(function* () {
      const destination = yield* hostileServer((_, response) => response.end(body));
      const backups = yield* BackupStore;
      const failure = yield* Effect.flip(backups.list(destination));
      assert.strictEqual(failure._tag, "BackupStoreError");
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );

  it.live("asks again when the connection drops inside an answer", () =>
    Effect.gen(function* () {
      let asked = 0;
      const destination = yield* hostileServer((_, response) => {
        asked += 1;
        if (asked > 1) {
          response.end(page(""));
          return;
        }
        response.writeHead(200, { "content-length": "1000" });
        response.write("<ListBucketResult>", () => response.destroy());
      });
      const backups = yield* BackupStore;
      const listed = yield* backups.list(destination);
      assert.deepStrictEqual(listed, [{ key: "a.tar", bytes: 1 }]);
      assert.strictEqual(asked, 2);
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );

  it.live("gives up on an upload listing that never advances", () =>
    Effect.gen(function* () {
      const destination = yield* hostileServer((_, response) =>
        response.end(
          "<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><NextKeyMarker>k</NextKeyMarker><NextUploadIdMarker>u</NextUploadIdMarker></ListMultipartUploadsResult>",
        ),
      );
      const backups = yield* BackupStore;
      const failure = yield* Effect.flip(backups.sweepStaging(destination, () => true));
      assert.include(failure.message, "never finished its listing");
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );

  it.live("never aborts an upload outside its prefix, or without a date it can read", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const upload = (key: string, initiated: string) =>
        `<Upload><Key>${key}</Key><UploadId>id</UploadId><Initiated>${initiated}</Initiated></Upload>`;
      const destination = yield* hostileServer((request, response) => {
        asked.push(request.method ?? "");
        response.end(
          `<ListMultipartUploadsResult>${upload("node-b/x", "2020-01-01T00:00:00.000Z")}${upload("node-a/x", "someday")}</ListMultipartUploadsResult>`,
        );
      });
      const backups = yield* BackupStore;
      yield* Effect.exit(backups.sweepStaging(destination, () => true));
      assert.notInclude(asked, "DELETE");
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );

  it.live("does not ask again for what the bucket says it cannot do", () =>
    Effect.gen(function* () {
      let asked = 0;
      const destination = yield* hostileServer((_, response) => {
        asked += 1;
        response.writeHead(501);
        response.end();
      });
      const backups = yield* BackupStore;
      const failure = yield* Effect.flip(backups.head(destination, "a.tar"));
      assert.include(failure.message, "HTTP 501");
      assert.strictEqual(asked, 1);
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );
});

describe("S3Store error bodies", () => {
  it.live("sweeps a multipart upload whose abort was refused once credentials work again", () =>
    Effect.gen(function* () {
      const pending = new Map<string, number>();
      let uploadCount = 0;
      let revoked = false;
      let aborts = 0;
      const destination = yield* hostileServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://stub");
        const id = url.searchParams.get("uploadId") ?? "";
        if (request.method === "DELETE") aborts++;
        if (revoked) {
          response.statusCode = 403;
          response.end(
            "<Error><Code>AccessDenied</Code><Message>credential revoked</Message></Error>",
          );
        } else if (request.method === "GET" && url.searchParams.has("uploads")) {
          response.end(
            `<ListMultipartUploadsResult>${Arr.join(
              Arr.map(
                [...pending.keys()],
                (upload) =>
                  `<Upload><Key>node-a/a.tar</Key><UploadId>${upload}</UploadId><Initiated>2020-01-01T00:00:00.000Z</Initiated></Upload>`,
              ),
              "",
            )}</ListMultipartUploadsResult>`,
          );
        } else if (request.method === "DELETE") {
          pending.delete(id);
          response.statusCode = 204;
          response.end();
        } else if (request.method === "POST" && url.searchParams.has("uploads")) {
          const next = `upload-${++uploadCount}`;
          pending.set(next, 0);
          response.end(
            `<InitiateMultipartUploadResult><UploadId>${next}</UploadId></InitiateMultipartUploadResult>`,
          );
        } else if (request.method === "PUT") {
          pending.set(id, (pending.get(id) ?? 0) + 1);
          if (id === "upload-1") revoked = true;
          response.setHeader("etag", '"part"');
          response.end();
        } else {
          pending.delete(id);
          response.end("<CompleteMultipartUploadResult/>");
        }
      });
      const backups = yield* BackupStore;
      const bytes = new Uint8Array(S3Store.PART_BYTES + 1);
      const failed = yield* Effect.flip(backups.put(destination, "a.tar", bytes));
      assert.strictEqual(failed._tag, "BackupStoreError");
      assert.include(failed.message, "AccessDenied");
      assert.strictEqual(aborts, 1);
      assert.deepStrictEqual([...pending], [["upload-1", 1]]);
      revoked = false;
      const swept = yield* backups.sweepStaging(destination, (key) => key === "a.tar");
      assert.deepStrictEqual(swept, ["a.tar"]);
      assert.strictEqual(pending.size, 0, "the failed upload still occupies bucket storage");
      assert.strictEqual((yield* backups.put(destination, "a.tar", bytes)).bytes, bytes.length);
      assert.strictEqual(pending.size, 0);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("keeps S3's code and message, never the rest of what the endpoint answered", () =>
    Effect.gen(function* () {
      const backups = yield* BackupStore;
      const page = yield* hostileServer((_, response) => {
        response.writeHead(403, { "content-type": "text/html" });
        response.end("<html>internal admin page: token=hunter2</html>");
      });
      const fromPage = yield* Effect.flip(backups.remove(page, "a.tar"));
      assert.isTrue(fromPage._tag === "BackupStoreError" && fromPage.detail === "HTTP 403");
      const s3Error = yield* hostileServer((_, response) => {
        response.writeHead(403);
        response.end(
          '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access &amp; denied</Message><Secret>hunter2</Secret></Error>',
        );
      });
      const fromS3 = yield* Effect.flip(backups.remove(s3Error, "a.tar"));
      assert.strictEqual(
        fromS3.message,
        "backup store delete a.tar: AccessDeniedException: Access & denied",
      );
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("reports a completion that answers 200 with an error by its code alone", () =>
    Effect.gen(function* () {
      const backups = yield* BackupStore;
      const destination = yield* hostileServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://stub");
        if (url.searchParams.has("uploads")) {
          response.writeHead(200);
          response.end(
            "<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>",
          );
        } else if (url.searchParams.has("partNumber")) {
          response.writeHead(200, { etag: '"e"' });
          response.end();
        } else if (request.method === "POST") {
          response.writeHead(200);
          response.end(
            "<Error><Code>InternalError</Code><Message>retry</Message><Trace>hunter2</Trace></Error>",
          );
        } else {
          response.writeHead(204);
          response.end();
        }
      });
      const chunk = new Uint8Array(1024 * 1024).fill(1);
      const body = Stream.fromIterable(
        Arr.makeBy(Math.ceil(S3Store.PART_BYTES / chunk.length) + 1, () => chunk),
      );
      const failure = yield* Effect.flip(backups.put(destination, "big.tar", body));
      assert.isTrue(
        failure._tag === "BackupStoreError" && failure.detail === "InternalError: retry",
      );
    }).pipe(Effect.scoped, Effect.provide(bounded)),
  );
});

const putOne = Effect.fn("BackupStoreTest.putOne")(function* (destination: Destination) {
  const backups = yield* BackupStore;
  return yield* backups.put(destination, "a.tar", encoder.encode("x"));
});

describe("S3Reach", () => {
  it("walls off loopback, unspecified and link-local addresses, and nothing private", () => {
    const walled = [
      "127.0.0.1",
      "127.8.9.10",
      "0.0.0.0",
      "169.254.169.254",
      "100.100.100.200",
      "::1",
      "::",
      "fe80::1",
      "fd00:ec2::254",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
    ];
    const open = ["10.0.0.5", "172.17.0.1", "192.168.1.20", "fd0a:42::1", "8.8.8.8", "2001:db8::1"];
    assert.deepStrictEqual(
      Arr.filter(walled, (address) => !S3Reach.walledAddress(address)),
      [],
    );
    assert.deepStrictEqual(Arr.filter(open, S3Reach.walledAddress), []);
  });

  it("lets only the node admin's exact origins reach the wall", () => {
    const reach = S3Reach.make(["http://127.0.0.1:9000/", "http://minio.local:9000"]);
    const refused = (url: string) => reach.refusal(new URL(url)) !== undefined;
    assert.isFalse(refused("http://127.0.0.1:9000"));
    assert.isFalse(refused("http://minio.local:9000"));
    assert.isFalse(refused("https://s3.example.com"));
    assert.isFalse(refused("http://192.168.1.20:9000"));
    assert.isTrue(refused("http://127.0.0.1:4180"));
    assert.isTrue(refused("https://127.0.0.1:9000"));
    assert.isTrue(refused("http://[::1]:9000"));
    assert.isTrue(refused("http://[::ffff:127.0.0.1]:9000"));
    assert.isTrue(refused("http://169.254.169.254"));
    assert.isTrue(refused("http://minio.local:4180"));
    assert.include(reach.refusal(new URL("http://[::1]:9000")), "ALLOCO_S3_LOOPBACK_ORIGINS");
  });

  it("walls off project networks, old and new, and leaves the LAN open", () => {
    const networks = ["10.43.0.0/16", "fd0a:42:1::/48", "10.42.7.0/24", "fd0a:42:0:7::/64"];
    const reach = S3Reach.make(["http://10.43.1.9:9000"], networks);
    const refused = (url: string) => reach.refusal(new URL(url));
    for (const url of [
      "http://10.43.1.2:9000",
      "http://10.43.1.1",
      "http://[fd0a:42:1:1::2]:9000",
      "http://10.42.7.3:9000",
      "http://[::ffff:10.42.7.3]:9000",
      "http://[fd0a:42:0:7::3]",
    ]) {
      assert.include(refused(url), "on a project network of this node", url);
    }
    for (const url of [
      "http://10.43.1.9:9000",
      "http://10.42.8.3:9000",
      "http://192.168.1.20:9000",
      "http://172.17.0.2:9000",
      "https://s3.example.com",
    ]) {
      assert.isUndefined(refused(url), url);
    }
  });

  it.effect(
    "refuses a loopback endpoint before sending anything, unless its origin is allowed",
    () =>
      Effect.gen(function* () {
        const stub = yield* stubServer;
        const guarded = yield* Effect.flip(
          putOne(s3(stub)).pipe(Effect.provide(layer.pipe(Layer.provide(Client.layer)))),
        );
        assert.strictEqual(guarded._tag, "BackupDestinationInvalid");
        assert.include(guarded.message, "ALLOCO_S3_LOOPBACK_ORIGINS");
        assert.deepStrictEqual(stub.requests, []);
        const allowed = layerWith(undefined, S3Reach.make([stub.endpoint])).pipe(
          Layer.provide(Client.layer),
        );
        yield* putOne(s3(stub)).pipe(Effect.provide(allowed));
        assert.strictEqual(stub.objects.size, 1);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a name that resolves to loopback when it connects, unless allowed", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const named = stub.endpoint.replace("127.0.0.1", "localhost");
      const put = (origins: ReadonlyArray<string>) =>
        putOne(s3({ ...stub, endpoint: named })).pipe(
          Effect.provide(
            layerWith(undefined, S3Reach.anywhere).pipe(Layer.provide(S3Reach.httpClient(origins))),
          ),
        );
      const refused = yield* Effect.flip(put([]));
      assert.strictEqual(refused._tag, "BackupStoreError");
      assert.include(refused.message, "loopback");
      assert.deepStrictEqual(stub.requests, []);
      yield* put([named]);
      assert.strictEqual(stub.objects.size, 1);
    }).pipe(Effect.scoped),
  );
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const backup = (
  id: string,
  createdAt: number,
  kind: Prune.BackupKind = "scheduled",
  state: Prune.Candidate["state"] = "done",
  seq = createdAt,
): Prune.Candidate => ({ id, kind, state, unsaved: false, seq, createdAt });

describe("Prune", () => {
  it("never selects manual or safety backups, nor unfinished ones", () => {
    const backups = [
      backup("manual", 0, "manual"),
      backup("safety", 1, "safety"),
      backup("running", 2, "scheduled", "running"),
      backup("failed", 3, "scheduled", "failed"),
      backup("old", 4),
      backup("new", 5),
    ];
    assert.deepStrictEqual(Prune.prunable(backups, { last: 1 }), ["old"]);
  });

  it("keeps the newest confirmed backup beside the unsaved ones the tiers keep", () => {
    const unsaved = (id: string, at: number) => ({ ...backup(id, at), unsaved: true });
    const backups = [backup("older", 0), backup("saved", 1), unsaved("a", 2), unsaved("b", 3)];
    assert.deepStrictEqual(Prune.prunable(backups, { last: 1 }), ["older", "a"]);
    const saved = [...backups, backup("newest", 4)];
    assert.deepStrictEqual(Prune.prunable(saved, { last: 1 }), ["older", "saved", "a", "b"]);
    assert.deepStrictEqual(Prune.prunable([unsaved("a", 0), unsaved("b", 1)], { last: 1 }), ["a"]);
  });

  it("keeps the newest of each of the most recent hours, days, weeks and months", () => {
    const start = Date.UTC(2026, 0, 1);
    const hourly = Arr.makeBy(48, (index) => backup(`h${index}`, start + index * HOUR));
    assert.deepStrictEqual(
      Arr.sort(Prune.prunable(hourly, { hourly: 3, daily: 2 }), (a: string, b: string) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
      Arr.sort(
        Arr.map(
          Arr.filter(Arr.range(0, 44), (index) => index !== 23),
          (index) => `h${index}`,
        ),
        (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0),
      ),
    );
    const monthly = Arr.makeBy(90, (index) => backup(`d${index}`, start + index * DAY));
    const kept = Arr.filter(
      monthly,
      (candidate) => !Prune.prunable(monthly, { monthly: 3, weekly: 1 }).includes(candidate.id),
    );
    assert.deepStrictEqual(
      Arr.map(kept, (candidate) => candidate.id),
      ["d30", "d58", "d89"],
    );
  });

  it("always keeps the latest finished scheduled capture, whatever the tiers and the clock", () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let round = 0; round < 5_000; round++) {
      const count = 1 + rand(40);
      const backups = Arr.makeBy(count, (index) =>
        // Taken in index order; the clock that dated them stepped back and forth meanwhile.
        backup(
          `b${index}`,
          rand(4) === 0 ? rand(10) * HOUR : rand(400) * DAY + rand(24) * HOUR,
          "scheduled",
          "done",
          index,
        ),
      );
      const tiers = {
        last: rand(3),
        hourly: rand(3),
        daily: rand(3),
        weekly: rand(3),
        monthly: rand(3),
      };
      const doomed = Prune.prunable(backups, tiers);
      const configured = Object.values(tiers).some((n) => n > 0);
      if (!configured) {
        assert.deepStrictEqual(doomed, []);
        continue;
      }
      const survivors = backups.filter((b) => !doomed.includes(b.id));
      assert.isTrue(
        survivors.some((b) => b.seq === count - 1),
        `round ${round}: newest pruned with last ${tiers.last}, hourly ${tiers.hourly}, daily ${tiers.daily}, weekly ${tiers.weekly}, monthly ${tiers.monthly}`,
      );
      assert.isAtLeast(survivors.length, 1);
      assert.strictEqual(new Set(doomed).size, doomed.length);
    }
  });

  it("deletes nothing when no rule keeps anything", () => {
    assert.deepStrictEqual(Prune.prunable([backup("a", 0), backup("b", 1)], {}), []);
  });
});
