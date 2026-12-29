import { sha256Hex } from "@alloco/core/crypto/Crypto.ts";
import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { expectValue } from "#units/TestLifecycle.ts";

import { type Destination } from "./BackupDestination.ts";
import * as BackupStore from "./BackupStore.ts";
import * as LocalStore from "./LocalStore.ts";
import { PART_BYTES } from "./S3Store.ts";
import { CREDENTIALS, s3, s3Error, stubServer, stubServerWith, type Tamper } from "./TestS3.ts";

const KEY = "vol_a/bak_1.tar.zst";
const OBJECT = `node-a/${KEY}`;

const encode = (text: string) => new TextEncoder().encode(text);

const store = BackupStore.layer.pipe(Layer.provide(Client.layer), Layer.merge(BunFileSystem.layer));

const tempRoot = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "alloco-backups-" }),
);

const readText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

const filesIn = (root: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readDirectory(root, { recursive: true })).pipe(
    Effect.map((names) => names.toSorted()),
  );

const local = (root: string): Destination => ({ kind: "local", root });

/** `parts` whole parts and a bit, no two alike, in chunks that straddle them. */
const bodyOf = (parts: number) => {
  const bytes = new Uint8Array(parts * PART_BYTES + 1000);
  for (let at = 0; at < bytes.length; at += 4096) bytes[at] = 1 + Math.floor(at / PART_BYTES);
  const chunk = 3 * 1024 * 1024 + 17;
  const chunks = Arr.makeBy(Math.ceil(bytes.length / chunk), (index) =>
    bytes.subarray(index * chunk, (index + 1) * chunk),
  );
  return { bytes, stream: Stream.fromIterable(chunks) };
};

const isPart = ({ method, params }: Parameters<Tamper>[0], part: number) =>
  method === "PUT" && params.get("partNumber") === String(part);
const isCompletion = ({ method, params }: Parameters<Tamper>[0]) =>
  method === "POST" && params.has("uploadId");

describe.each(["local", "s3"] as const)("a %s destination", (kind) => {
  const destination = Effect.gen(function* () {
    if (kind === "s3") return yield* Effect.map(stubServer, (stub) => s3(stub));
    return yield* Effect.map(tempRoot, local);
  });

  it.effect("writes, reads back, lists and removes an object", () =>
    Effect.gen(function* () {
      const to = yield* destination;
      const backups = yield* BackupStore.BackupStore;
      const body = encode("volume contents");
      const written = yield* backups.put(to, KEY, body, sha256Hex(body));
      assert.deepInclude(written, { bytes: body.length, sha256: sha256Hex(body) });
      yield* backups.verify(to, KEY, written);
      yield* backups.put(to, "vol_b/bak_2.tar", body);
      const found = { key: KEY, bytes: body.length };
      yield* expectValue(readText(backups.get(to, KEY)), "volume contents");
      yield* expectValue(backups.head(to, KEY), Option.some(found));
      yield* expectValue(backups.list(to, "vol_a/"), [found]);
      const all = yield* backups.list(to);
      assert.lengthOf(all, 2);
      yield* backups.remove(to, KEY);
      yield* backups.remove(to, KEY);
      yield* expectValue(backups.head(to, KEY), Option.none());
      const missing = yield* backups.get(to, KEY).pipe(Stream.runDrain, Effect.flip);
      assert.strictEqual(missing._tag, "BackupNotFound");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("keeps nothing of a body that fails or is not the one expected", () =>
    Effect.gen(function* () {
      const to = yield* destination;
      const backups = yield* BackupStore.BackupStore;
      const { stream } = bodyOf(1);
      const corrupt = yield* Effect.flip(backups.put(to, KEY, stream, sha256Hex("another")));
      assert.strictEqual(corrupt._tag, "BackupCorrupt");
      const cut = Stream.concat(stream, Stream.fail("the source failed" as const));
      yield* expectValue(Effect.flip(backups.put(to, KEY, cut)), "the source failed");
      yield* expectValue(backups.list(to), []);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("refuses keys that leave the destination", () =>
    Effect.gen(function* () {
      const to = yield* destination;
      const backups = yield* BackupStore.BackupStore;
      for (const key of ["../escape.tar", "/etc/passwd", "a/../../b", "a//b", "./a", "", "a/.."]) {
        const refused = yield* Effect.flip(backups.put(to, key, encode("x")));
        assert.strictEqual(refused._tag, "BackupDestinationInvalid", key);
      }
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});

describe("LocalStore", () => {
  it.effect("writes over what a put killed midway left, and removes it with its object", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore.BackupStore;
      const temporary = `${root}/vol_a/.bak_1.tar.zst.tmp`;
      const fs = yield* FileSystem.FileSystem;
      const killed = Effect.andThen(
        fs.makeDirectory(`${root}/vol_a`, { recursive: true }),
        fs.writeFileString(temporary, "a partial archive, longer than the next"),
      );
      yield* killed;
      yield* expectValue(backups.list(local(root)), []);
      yield* backups.put(local(root), KEY, encode("whole"));
      yield* expectValue(filesIn(root), ["vol_a", KEY]);
      yield* expectValue(readText(backups.get(local(root), KEY)), "whole");
      yield* killed;
      yield* backups.remove(local(root), KEY);
      yield* expectValue(filesIn(root), ["vol_a"]);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("has the folder of a new archive on the disk before it says it is stored", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const fs = yield* FileSystem.FileSystem;
      const done: Array<string> = [];
      const told = <A, E>(what: string, effect: Effect.Effect<A, E>) =>
        Effect.tap(effect, () => Effect.sync(() => done.push(what)));
      const watched = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => told("renamed", fs.rename(from, to)),
        open: (path, options) =>
          Effect.map(fs.open(path, options), (file) => {
            const what = path === `${root}/vol_a` ? "folder synced" : "file synced";
            return Object.defineProperty(file, "sync", { value: told(what, file.sync) });
          }),
      });
      const { put } = yield* Effect.provideService(LocalStore.make, FileSystem.FileSystem, watched);
      yield* put<never>({ kind: "local", root }, KEY, encode("whole"));
      assert.deepStrictEqual(done, ["file synced", "renamed", "folder synced"]);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("reads no link, folder or file outside, and names no path of the host", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const outside = yield* tempRoot;
      const backups = yield* BackupStore.BackupStore;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${outside}/secret.tar`, "secret");
      yield* fs.symlink(`${outside}/secret.tar`, `${root}/planted.tar`);
      yield* fs.symlink(outside, `${root}/linked`);
      yield* fs.makeDirectory(`${root}/folder.tar/held`, { recursive: true });
      for (const key of ["planted.tar", "linked/secret.tar", "folder.tar"]) {
        const refused = yield* backups.get(local(root), key).pipe(Stream.runDrain, Effect.flip);
        assert.strictEqual(refused._tag, "BackupDestinationInvalid", key);
        assert.notInclude(refused.message, root);
      }
      const failed = yield* Effect.flip(backups.put(local(root), "folder.tar", encode("x")));
      assert.strictEqual(failed.message, "backup store put folder.tar: EISDIR");
      const gone = yield* Effect.flip(backups.put(local(`${root}/unmounted`), KEY, encode("x")));
      assert.strictEqual(gone._tag, "BackupDestinationInvalid");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("finds an object changed after it was written", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const backups = yield* BackupStore.BackupStore;
      const written = yield* backups.put(local(root), KEY, encode("original"));
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${root}/${KEY}`, "tampered");
      const failure = yield* Effect.flip(backups.verify(local(root), KEY, written));
      assert.strictEqual(failure._tag, "BackupCorrupt");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});

describe("S3Store", () => {
  const same = (stored: Uint8Array | undefined, bytes: Uint8Array) =>
    assert.isTrue(Buffer.from(stored ?? []).equals(bytes), "the object is not the body");

  it.live("uploads in parts, and sends again only the one that failed in a way that passes", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const stub = yield* stubServerWith((call, answer) => {
        const part = call.params.get("partNumber");
        if (part === null) return answer;
        sent.push(part);
        if (part !== "2" || sent.filter((each) => each === "2").length > 2) return answer;
        // A dropped connection, then a busy bucket.
        return sent.filter((each) => each === "2").length === 1
          ? Effect.undefined
          : Effect.succeed(s3Error(500, "InternalError"));
      });
      const backups = yield* BackupStore.BackupStore;
      const body = bodyOf(3);
      const written = yield* backups.put(s3(stub), KEY, body.stream);
      assert.deepStrictEqual(sent.toSorted(), ["1", "2", "2", "2", "3", "4"]);
      yield* backups.verify(s3(stub), KEY, written);
      same(stub.objects.get(OBJECT), body.bytes);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([
    ["bad credentials", s3Error(403, "InvalidAccessKeyId"), "InvalidAccessKeyId"],
    ["a missing bucket", s3Error(404, "NoSuchBucket"), "the bucket does not exist"],
  ] as const)("gives up at once for %s, leaving no parts", ([, reply, detail]) =>
    Effect.gen(function* () {
      let sent = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (!isPart(call, 2)) return answer;
        sent += 1;
        return Effect.succeed(reply);
      });
      stub.objects.set(OBJECT, encode("stored before"));
      const backups = yield* BackupStore.BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, bodyOf(2).stream));
      assert.include(failed.message, detail);
      assert.strictEqual(sent, 1);
      assert.strictEqual(stub.uploads.size, 0);
      same(stub.objects.get(OBJECT), encode("stored before"));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("knows its object is stored when the last answer to it is lost", () =>
    Effect.gen(function* () {
      let lost = false;
      const stub = yield* stubServerWith((call, answer) => {
        if (lost || !isCompletion(call)) return answer;
        lost = true;
        return Effect.as(answer, undefined);
      });
      const backups = yield* BackupStore.BackupStore;
      const body = bodyOf(1);
      const written = yield* backups.put(s3(stub), KEY, body.stream);
      assert.strictEqual(written.sha256, sha256Hex(body.bytes));
      same(stub.objects.get(OBJECT), body.bytes);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect.each([
    { why: "S3 refuses it in one part", parts: 0, status: 403, code: "AccessDenied" },
    { why: "S3 refuses its completion", parts: 1, status: 403, code: "AccessDenied" },
    { why: "somebody aborted its parts", parts: 1, status: 404, code: "NoSuchUpload" },
  ])("takes no older object of the same length for an upload where $why", ({ parts, ...said }) =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith((call, answer) =>
        isCompletion(call) || (call.method === "PUT" && !call.params.has("partNumber"))
          ? Effect.succeed(s3Error(said.status, said.code))
          : answer,
      );
      const body = bodyOf(parts);
      const older = new Uint8Array(body.bytes.length);
      stub.objects.set(OBJECT, older);
      const backups = yield* BackupStore.BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, body.stream));
      assert.include(failed.message, said.code);
      same(stub.objects.get(OBJECT), older);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("fails an upload whose completion the bucket answers with an error in a 200", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith((call, answer) =>
        isCompletion(call) ? Effect.succeed(s3Error(200, "InvalidPart")) : answer,
      );
      const backups = yield* BackupStore.BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, bodyOf(1).stream));
      assert.include(failed.message, "InvalidPart");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("aborts an interrupted upload, and lets the ones that waited for it go", () =>
    Effect.gen(function* () {
      const held = yield* Queue.unbounded<string>();
      const stub = yield* stubServerWith((call, answer) =>
        call.key.endsWith("held.tar") && isPart(call, 1)
          ? Effect.andThen(Queue.offer(held, call.key), Effect.never)
          : answer,
      );
      const backups = yield* BackupStore.BackupStore;
      const put = (key: string) =>
        Effect.forkChild(backups.put(s3(stub), `vol_a/${key}`, bodyOf(1).stream));
      const first = yield* put("1.held.tar");
      const second = yield* put("2.held.tar");
      const waiting = yield* put("free.tar");
      // The library cannot abort one that it interrupts while the bucket makes it: the sweep does.
      yield* Queue.takeN(held, 2);
      yield* Fiber.interruptAll([first, second]);
      yield* Fiber.join(waiting);
      assert.deepStrictEqual([...stub.objects.keys()], ["node-a/vol_a/free.tar"]);
      assert.strictEqual(stub.uploads.size, 0, "its parts still occupy the bucket");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each(["put", "remove"] as const)(
    "%s clears what a killed upload of the same object left, and no other",
    (how) =>
      Effect.gen(function* () {
        const stub = yield* stubServer;
        stub.uploads.set("killed", { key: OBJECT, parts: new Map() });
        stub.uploads.set("another", { key: `${OBJECT}.more`, parts: new Map() });
        const backups = yield* BackupStore.BackupStore;
        yield* how === "put"
          ? backups.put(s3(stub), KEY, encode("x"))
          : backups.remove(s3(stub), KEY);
        assert.deepStrictEqual([...stub.uploads.keys()], ["another"]);
      }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("clears only uploads it owns, below its prefix, too old for anyone to be sending", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 28));
      const old = "2026-12-25T22:00:00.000Z";
      const kept = {
        young: { key: `node-a/${KEY}`, initiated: "2026-12-26T00:00:00.000Z" },
        undated: { key: `node-a/${KEY}` },
        blank: { key: `node-a/${KEY}`, initiated: "" },
        foreign: { key: "node-a/holiday.mp4", initiated: old },
        elsewhere: { key: `node-b/${KEY}`, initiated: old },
      };
      const stub = yield* stubServerWith((call, answer) =>
        // A bucket that does not mind the prefix it was asked for.
        call.params.has("uploads") && call.params.has("prefix")
          ? Effect.suspend(() => (call.params.delete("prefix"), answer))
          : answer,
      );
      for (const [id, upload] of Object.entries({
        ...kept,
        left: { key: `node-a/${KEY}`, initiated: old },
      })) {
        stub.uploads.set(id, { ...upload, parts: new Map() });
      }
      const backups = yield* BackupStore.BackupStore;
      const sweep = backups.sweepUploads(s3(stub), (key) => key === KEY);
      yield* expectValue(sweep, [KEY]);
      assert.sameMembers(
        [...stub.uploads.keys()],
        ["young", "undated", "blank", "foreign", "elsewhere"],
      );
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect.each([
    ["that lead round in a circle", ["a", "b", "a", "b", "a", "b"], 3],
    ["that go on, but not where", [""], 1],
  ] as const)("stops at pages of unfinished uploads %s", ([, markers, asked]) =>
    Effect.gen(function* () {
      let answered = 0;
      const stub = yield* stubServerWith(() => {
        const next = markers[answered] ?? "end";
        answered += 1;
        return Effect.succeed({
          status: 200,
          body: `<ListMultipartUploadsResult><IsTruncated>true</IsTruncated><NextKeyMarker>${next}</NextKeyMarker></ListMultipartUploadsResult>`,
        });
      });
      const backups = yield* BackupStore.BackupStore;
      yield* expectValue(
        backups.sweepUploads(s3(stub), () => true),
        [],
      );
      assert.lengthOf(stub.requests, asked);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([408, 429])("asks again when a proxy answers %i with a page of its own", (status) =>
    Effect.gen(function* () {
      let isBusy = true;
      const stub = yield* stubServerWith((_call, answer) => {
        if (!isBusy) return answer;
        isBusy = false;
        return Effect.succeed({ status, body: "<html>Slow down</html>" });
      });
      const backups = yield* BackupStore.BackupStore;
      yield* expectValue(backups.list(s3(stub)), []);
      assert.lengthOf(stub.requests, 2);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("finds an object replaced, cut short or gone after it was written", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore.BackupStore;
      const written = yield* backups.put(s3(stub), KEY, encode("original"));
      stub.objects.set(OBJECT, encode("replaced"));
      const replaced = yield* Effect.flip(backups.verify(s3(stub), KEY, written));
      assert.strictEqual(replaced._tag, "BackupCorrupt", "of the same length, with another ETag");
      stub.objects.set(OBJECT, encode("orig"));
      const short = yield* Effect.flip(backups.verify(s3(stub), KEY, written));
      assert.strictEqual(short._tag, "BackupCorrupt");
      stub.objects.delete(OBJECT);
      const gone = yield* Effect.flip(backups.verify(s3(stub), KEY, written));
      assert.strictEqual(gone._tag, "BackupNotFound");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("keeps nodes that share a bucket apart by their prefix", () =>
    Effect.gen(function* () {
      const stub = yield* stubServer;
      const backups = yield* BackupStore.BackupStore;
      const other = s3(stub, { prefix: "node-b" });
      yield* backups.put(s3(stub), KEY, encode("first node"));
      yield* backups.put(other, KEY, encode("second node"));
      yield* backups.remove(s3(stub), KEY);
      yield* expectValue(backups.list(s3(stub)), []);
      yield* expectValue(readText(backups.get(other, KEY)), "second node");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("asks a bucket that hangs once more, half a minute each, then gives up on it", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith(() => Effect.never);
      const backups = yield* BackupStore.BackupStore;
      const listing = yield* Effect.forkChild(Effect.flip(backups.list(s3(stub))));
      for (const asked of [1, 2]) {
        yield* Effect.promise(() => Bun.sleep(5)).pipe(
          Effect.repeat({ until: () => stub.requests.length === asked, times: 400 }),
        );
        assert.lengthOf(stub.requests, asked);
        yield* TestClock.adjust("30 seconds");
      }
      const failed = yield* Fiber.join(listing);
      assert.include(failed.message, "did not answer in time");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("reads no more of an answer than one may have", () =>
    Effect.gen(function* () {
      const MiB = 1024 * 1024;
      let sent = 0;
      const endless = (status: number) => ({
        status,
        body: Stream.fromIterable(Arr.replicate(new Uint8Array(MiB).fill(120), 64)).pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              sent += 1;
            }),
          ),
        ),
      });
      const backups = yield* BackupStore.BackupStore;
      const listing = yield* stubServerWith(() => Effect.succeed(endless(200)));
      const large = yield* Effect.flip(backups.list(s3(listing)));
      assert.include(large.message, "larger than 2 MiB");
      assert.lengthOf(listing.requests, 1, "it would only say as much again");
      const erring = yield* stubServerWith(() => Effect.succeed(endless(403)));
      const failed = yield* Effect.flip(backups.list(s3(erring)));
      assert.strictEqual(failed._tag, "BackupStoreError");
      assert.isBelow(sent, 100, "the bucket was read to its end");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  const page = (inside: string, end = "</ListBucketResult>") =>
    `<ListBucketResult>${inside}<Contents><Key>node-a/a.tar</Key><Size>1</Size></Contents>${end}`;

  it.effect.each([
    ["without its end", page("", "")],
    ["inside an entry", "<ListBucketResult><Contents><Key>node-a/a.tar</Key>"],
    ["with nothing", ""],
    [
      "that leads back to itself",
      page("<IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken>"),
    ],
    ["that goes on, but not where", page("<IsTruncated>true</IsTruncated>")],
    ["that is another page altogether", "<html><body>Welcome</body></html>"],
  ] as const)("never takes a listing %s for all there is", ([, body]) =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith(() => Effect.succeed({ status: 200, body }));
      const backups = yield* BackupStore.BackupStore;
      const failed = yield* Effect.flip(backups.list(s3(stub)));
      assert.strictEqual(failed._tag, "BackupStoreError");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.effect("says what S3 said of a failure, never the rest of an answer", () =>
    Effect.gen(function* () {
      const answers = [
        "<html>internal admin page: token=hunter2</html>",
        "<Error><Code>AccessDenied</Code><Message>denied</Message><Key>hunter2</Key></Error>",
      ];
      for (const body of answers) {
        const stub = yield* stubServerWith(() => Effect.succeed({ status: 403, body }));
        const backups = yield* BackupStore.BackupStore;
        const failed = yield* Effect.flip(backups.list(s3(stub)));
        assert.strictEqual(failed._tag, "BackupStoreError");
        assert.notInclude(failed.message, "hunter2");
      }
      const stub = yield* stubServer;
      const backups = yield* BackupStore.BackupStore;
      const forged = { ...CREDENTIALS, secretAccessKey: Redacted.make("wrong") };
      const refused = yield* Effect.flip(backups.list(s3(stub, { credentials: forged })));
      assert.include(refused.message, "SignatureDoesNotMatch");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});
