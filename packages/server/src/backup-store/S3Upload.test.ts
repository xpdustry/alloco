/** How `S3Store` uploads: parts side by side under one cap, sent again alone, nothing left staged. */
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";

import { sha256Hex } from "#crypto/Crypto.ts";

import { BackupStore, layerWith } from "./BackupStore.ts";
import * as S3Reach from "./S3Reach.ts";
import { PART_BYTES, PARTS_IN_FLIGHT } from "./S3Store.ts";
import { s3, s3Error, stubServerWith, type Tamper } from "./TestS3.ts";

const KEY = "vol_a/bak_1.tar.zst";
const OBJECT = `node-a/${KEY}`;

const limits = {
  requestTimeout: Duration.seconds(1),
  attempts: 3,
  retryDelay: Duration.millis(1),
};
const store = layerWith(limits, S3Reach.anywhere).pipe(Layer.provide(NodeHttpClient.layerNodeHttp));
/** For tests that hold an answer until something else happened. */
const patient = layerWith(undefined, S3Reach.anywhere).pipe(
  Layer.provide(NodeHttpClient.layerNodeHttp),
);

/** `parts` whole parts and a bit, no two parts alike, streamed in chunks that straddle them. */
const bodyOf = (parts: number) => {
  const bytes = new Uint8Array(parts * PART_BYTES + 1000);
  for (let at = 0; at < bytes.length; at += 4096) bytes[at] = 1 + Math.floor(at / PART_BYTES);
  const chunk = 3 * 1024 * 1024 + 17;
  const chunks = Arr.makeBy(Math.ceil(bytes.length / chunk), (index) =>
    bytes.subarray(index * chunk, (index + 1) * chunk),
  );
  return { bytes, stream: Stream.fromIterable(chunks) };
};

const partIn = (call: Parameters<Tamper>[0]) =>
  call.method === "PUT" ? Number(call.params.get("partNumber") ?? "0") : 0;
const isCompletion = (call: Parameters<Tamper>[0]) =>
  call.method === "POST" && call.params.has("uploadId");
const isCreation = (call: Parameters<Tamper>[0]) =>
  call.method === "POST" && call.params.has("uploads");

/** Counts the parts a bucket is receiving at once, and how often it got each. */
const counting = (reply: Tamper) => {
  const seen = { now: 0, peak: 0, sent: new Map<number, number>() };
  const tamper: Tamper = (call, answer) =>
    Effect.suspend(() => {
      const part = partIn(call);
      if (part === 0) return answer;
      seen.sent.set(part, (seen.sent.get(part) ?? 0) + 1);
      seen.now += 1;
      seen.peak = Math.max(seen.peak, seen.now);
      return Effect.ensuring(
        reply(call, answer),
        Effect.sync(() => {
          seen.now -= 1;
        }),
      );
    });
  return { seen, tamper };
};

describe("S3Store uploads", () => {
  it.live("keeps parts and their ETags in order when later ones are accepted first", () =>
    Effect.gen(function* () {
      const accepted: Array<number> = [];
      const others = yield* Deferred.make<void>();
      const stub = yield* stubServerWith((call, answer) => {
        const part = partIn(call);
        if (part === 0) return answer;
        const accept = Effect.tap(answer, () => {
          accepted.push(part);
          return part === 5 ? Deferred.succeed(others, undefined) : Effect.void;
        });
        return part === 1 ? Effect.andThen(Deferred.await(others), accept) : accept;
      });
      const backups = yield* BackupStore;
      const body = bodyOf(5);
      const written = yield* backups.put(s3(stub), KEY, body.stream, sha256Hex(body.bytes));
      assert.isAbove(accepted.indexOf(1), accepted.indexOf(5));
      assert.strictEqual(written.bytes, body.bytes.length);
      assert.strictEqual(sha256Hex(stub.objects.get(OBJECT) ?? ""), sha256Hex(body.bytes));
      assert.match(written.etag ?? "", /-6"$/u);
      yield* backups.verify(s3(stub), KEY, written);
    }).pipe(Effect.scoped, Effect.provide(patient)),
  );

  it.live("caps the parts in flight over every upload together", () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      const { seen, tamper } = counting((call, answer) =>
        call.key.endsWith("before.tar")
          ? answer
          : Effect.suspend(() =>
              seen.now >= PARTS_IN_FLIGHT ? Deferred.succeed(full, undefined) : Effect.void,
            ).pipe(Effect.andThen(Deferred.await(open)), Effect.andThen(answer)),
      );
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      const body = bodyOf(3);
      // An upload that is over gave back the slots it took, no more.
      yield* backups.put(s3(stub), "vol_a/before.tar", body.stream);
      seen.peak = 0;
      const keys = ["vol_a/1.tar", "vol_b/1.tar", "vol_c/1.tar", "vol_d/1.tar"];
      const uploads = yield* Effect.forEach(
        keys,
        (key) => Effect.forkChild(backups.put(s3(stub), key, body.stream)),
        { concurrency: 1 },
      );
      yield* Deferred.await(full);
      // Time for any part past the cap to arrive: whole requests come and go meanwhile.
      yield* Effect.forEach(Arr.range(1, 20), () => backups.head(s3(stub), KEY), {
        concurrency: 1,
      });
      assert.strictEqual(seen.now, PARTS_IN_FLIGHT);
      yield* Deferred.succeed(open, undefined);
      yield* Fiber.joinAll(uploads);
      assert.strictEqual(seen.peak, PARTS_IN_FLIGHT);
      for (const key of keys) {
        const stored = stub.objects.get(`node-a/${key}`) ?? "";
        assert.strictEqual(sha256Hex(stored), sha256Hex(body.bytes));
      }
    }).pipe(Effect.scoped, Effect.provide(patient)),
  );

  it.live.each([
    ["stalls", Effect.never],
    ["is dropped", Effect.undefined],
    ["gets a 500", Effect.succeed(s3Error(500, "InternalError"))],
    ["gets a 503", Effect.succeed(s3Error(503, "SlowDown"))],
    ["gets a 429", Effect.succeed(s3Error(429, "TooManyRequests"))],
    ["gets S3's 400 for a stalled body", Effect.succeed(s3Error(400, "RequestTimeout"))],
  ] as const)("sends a part that %s again, and no other", ([, reply]) =>
    Effect.gen(function* () {
      const { seen, tamper } = counting((call, answer) =>
        partIn(call) === 2 && seen.sent.get(2) === 1 ? reply : answer,
      );
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      const body = bodyOf(3);
      yield* backups.put(s3(stub), KEY, body.stream);
      assert.deepStrictEqual(
        [...seen.sent].toSorted(([a], [b]) => a - b),
        [
          [1, 1],
          [2, 2],
          [3, 1],
          [4, 1],
        ],
      );
      assert.strictEqual(sha256Hex(stub.objects.get(OBJECT) ?? ""), sha256Hex(body.bytes));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([
    ["bad credentials", s3Error(403, "InvalidAccessKeyId"), "InvalidAccessKeyId"],
    ["a missing bucket", s3Error(404, "NoSuchBucket"), "the bucket does not exist"],
    ["a malformed request", s3Error(400, "InvalidArgument"), "InvalidArgument"],
    ["a request it cannot serve", s3Error(501, "NotImplemented"), "NotImplemented"],
  ] as const)("never sends a part again for %s", ([, reply, detail]) =>
    Effect.gen(function* () {
      const { seen, tamper } = counting((call, answer) =>
        partIn(call) === 2 ? Effect.succeed(reply) : answer,
      );
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, bodyOf(3).stream));
      assert.include(failed.message, detail);
      assert.strictEqual(seen.sent.get(2), 1);
      assert.strictEqual(stub.uploads.size, 0);
      assert.strictEqual(stub.objects.size, 0);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("aborts an interrupted upload, and gives its slots back", () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      const { seen, tamper } = counting((call, answer) => {
        if (!call.key.endsWith("held.tar")) return answer;
        return Effect.andThen(
          seen.now === PARTS_IN_FLIGHT ? Deferred.succeed(full, undefined) : Effect.void,
          Effect.never,
        );
      });
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      const body = bodyOf(6);
      const upload = yield* Effect.forkChild(backups.put(s3(stub), "vol_a/held.tar", body.stream));
      yield* Deferred.await(full);
      assert.strictEqual(stub.uploads.size, 1);
      const aborted = yield* Fiber.interrupt(upload).pipe(Effect.timeoutOption("10 seconds"));
      assert.isTrue(Option.isSome(aborted));
      assert.strictEqual(stub.uploads.size, 0, "its parts still occupy the bucket");
      assert.strictEqual(stub.objects.size, 0);
      yield* backups.put(s3(stub), KEY, body.stream);
      assert.isTrue(stub.objects.has(OBJECT));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("never completes a body that fails or does not match its SHA-256", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith();
      const backups = yield* BackupStore;
      const body = bodyOf(2);
      const corrupt = yield* Effect.flip(
        backups.put(s3(stub), KEY, body.stream, sha256Hex("another")),
      );
      assert.strictEqual(corrupt._tag, "BackupCorrupt");
      const cut = body.stream.pipe(Stream.concat(Stream.fail("the source failed" as const)));
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, cut));
      assert.strictEqual(failed, "the source failed");
      assert.strictEqual(stub.uploads.size, 0);
      assert.isFalse(Arr.some(stub.requests, (line) => /^POST .*uploadId/u.test(line)));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("sees a dropped connection at once, without waiting for the timeout", () =>
    Effect.gen(function* () {
      const { seen, tamper } = counting((call, answer) =>
        partIn(call) === 2 && seen.sent.get(2) === 1 ? Effect.undefined : answer,
      );
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      yield* backups.put(s3(stub), KEY, bodyOf(3).stream);
      assert.strictEqual(seen.sent.get(2), 2);
      // `patient` allows each request two minutes, longer than this test may run.
    }).pipe(Effect.scoped, Effect.provide(patient)),
  );

  it.live("completes again after a 200 that carries a passing error, and only then", () =>
    Effect.gen(function* () {
      let said = "InternalError";
      let completions = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (!isCompletion(call)) return answer;
        completions += 1;
        return completions === 1 ? Effect.succeed({ ...s3Error(200, said) }) : answer;
      });
      const backups = yield* BackupStore;
      yield* backups.put(s3(stub), KEY, bodyOf(1).stream);
      assert.strictEqual(completions, 2);
      said = "InvalidPart";
      completions = 0;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, bodyOf(1).stream));
      assert.include(failed.message, "InvalidPart");
      assert.strictEqual(completions, 1);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("never takes an older object of the same size for an upload someone else aborted", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith((call, answer) =>
        isCompletion(call)
          ? Effect.suspend(() => {
              stub.uploads.clear();
              return answer;
            })
          : answer,
      );
      const body = bodyOf(1);
      stub.objects.set(OBJECT, new Uint8Array(body.bytes.length));
      const backups = yield* BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, body.stream));
      assert.include(failed.message, "aborted before it finished");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("leaves an object already stored alone when a new upload of it fails early", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith((call, answer) =>
        partIn(call) === 2 ? Effect.succeed(s3Error(403, "AccessDenied")) : answer,
      );
      stub.objects.set(OBJECT, new TextEncoder().encode("stored before"));
      const backups = yield* BackupStore;
      yield* Effect.flip(backups.put(s3(stub), KEY, bodyOf(3).stream));
      assert.strictEqual(stub.uploads.size, 0);
      assert.isTrue(stub.objects.has(OBJECT));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("sweeps on past an upload that is gone by the time it is aborted", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith((call, answer) =>
        call.method === "DELETE" && call.params.get("uploadId") === "gone"
          ? Effect.succeed(s3Error(404, "NoSuchUpload"))
          : answer,
      );
      stub.uploads.set("gone", { key: OBJECT, initiated: 0, parts: new Map() });
      stub.uploads.set("stale", { key: `${OBJECT}.2`, initiated: 0, parts: new Map() });
      const backups = yield* BackupStore;
      yield* backups.sweepStaging(s3(stub), () => true);
      assert.deepStrictEqual([...stub.uploads.keys()], ["gone"]);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([
    // Nobody learnt the first one's ID. It holds no parts, and a sweep or removal clears it.
    ["creating", isCreation, 1],
    ["completing", isCompletion, 0],
  ] as const)("survives the answer to %s the upload being lost", ([, lost, left]) =>
    Effect.gen(function* () {
      let dropped = false;
      const stub = yield* stubServerWith((call, answer) => {
        if (dropped || !lost(call)) return answer;
        dropped = true;
        return Effect.as(answer, undefined);
      });
      const backups = yield* BackupStore;
      const body = bodyOf(1);
      const written = yield* backups.put(s3(stub), KEY, body.stream);
      assert.isTrue(dropped);
      yield* backups.verify(s3(stub), KEY, written);
      assert.strictEqual(sha256Hex(stub.objects.get(OBJECT) ?? ""), sha256Hex(body.bytes));
      assert.strictEqual(stub.uploads.size, left);
      assert.isTrue(Arr.every([...stub.uploads.values()], (upload) => upload.parts.size === 0));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([
    ["a multipart upload", 1, isCompletion],
    ["a single PUT", 0, (call: Parameters<Tamper>[0]) => call.method === "PUT"],
  ] as const)("knows its own object when the last answer to %s is lost", ([, parts, last]) =>
    Effect.gen(function* () {
      let asked = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (!last(call)) return answer;
        asked += 1;
        return asked < limits.attempts ? Effect.undefined : Effect.as(answer, undefined);
      });
      const backups = yield* BackupStore;
      const body = bodyOf(parts);
      const written = yield* backups.put(s3(stub), KEY, body.stream);
      assert.strictEqual(asked, limits.attempts);
      yield* backups.verify(s3(stub), KEY, written);
      assert.strictEqual(sha256Hex(stub.objects.get(OBJECT) ?? ""), sha256Hex(body.bytes));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("never takes another upload's object of the same size for its own", () =>
    Effect.gen(function* () {
      let asked = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (!isCompletion(call)) return answer;
        asked += 1;
        if (asked > 1) return answer;
        stub.uploads.clear();
        return Effect.undefined;
      });
      const body = bodyOf(1);
      const other = new Uint8Array(body.bytes.length);
      stub.objects.set(OBJECT, other);
      const backups = yield* BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, body.stream));
      assert.include(failed.message, "aborted before it finished");
      assert.strictEqual(asked, 2);
      assert.strictEqual(stub.objects.get(OBJECT), other);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([
    ["is refused", Effect.succeed(s3Error(400, "InvalidPart"))],
    ["is never answered", Effect.undefined],
  ] as const)("leaves a stored object alone when the completion %s", ([, reply]) =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith((call, answer) => (isCompletion(call) ? reply : answer));
      const stored = new TextEncoder().encode("stored before");
      stub.objects.set(OBJECT, stored);
      const backups = yield* BackupStore;
      const failed = yield* Effect.flip(backups.put(s3(stub), KEY, bodyOf(1).stream));
      assert.strictEqual(failed._tag, "BackupStoreError");
      assert.strictEqual(stub.uploads.size, 0);
      assert.strictEqual(stub.objects.get(OBJECT), stored);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live.each([
    ["before it says anything", "  \n "],
    ["inside its result", "<CompleteMultipartUploadResult xmlns='s3'><ETag>"],
  ] as const)("completes again after a 200 cut short %s", ([, body]) =>
    Effect.gen(function* () {
      let completions = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (!isCompletion(call)) return answer;
        completions += 1;
        return completions === 1 ? Effect.succeed({ status: 200, body }) : answer;
      });
      const backups = yield* BackupStore;
      const archive = bodyOf(1);
      yield* backups.put(s3(stub), KEY, archive.stream);
      assert.strictEqual(completions, 2);
      assert.strictEqual(sha256Hex(stub.objects.get(OBJECT) ?? ""), sha256Hex(archive.bytes));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("leaves other uploads of its object alone; removing the object clears them", () =>
    Effect.gen(function* () {
      const stub = yield* stubServerWith();
      stub.uploads.set("same", { key: OBJECT, parts: new Map() });
      stub.uploads.set("another", { key: `${OBJECT}.more`, parts: new Map() });
      const backups = yield* BackupStore;
      yield* backups.put(s3(stub), KEY, bodyOf(1).stream);
      assert.deepStrictEqual([...stub.uploads.keys()], ["same", "another"]);
      yield* backups.remove(s3(stub), KEY);
      assert.deepStrictEqual([...stub.uploads.keys()], ["another"]);
      assert.strictEqual(stub.objects.size, 0);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("sends to a bucket that never answers twice, then frees its slots for others", () =>
    Effect.gen(function* () {
      const { seen, tamper } = counting((call, answer) =>
        call.key.endsWith("silent.tar") ? Effect.never : answer,
      );
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      const silent = yield* Effect.forkChild(
        Effect.flip(backups.put(s3(stub), "vol_a/silent.tar", bodyOf(PARTS_IN_FLIGHT).stream)),
      );
      const failed = yield* Fiber.join(silent);
      assert.include(failed.message, "did not answer within");
      assert.deepStrictEqual([...new Set(seen.sent.values())], [2]);
      yield* backups.put(s3(stub), KEY, bodyOf(1).stream);
      assert.isTrue(stub.objects.has(OBJECT));
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("fails a removal that may leave uploads behind, unless the bucket refuses to say", () =>
    Effect.gen(function* () {
      let reply = s3Error(503, "SlowDown");
      const stub = yield* stubServerWith((call, answer) =>
        call.method === "GET" && call.params.has("uploads") ? Effect.succeed(reply) : answer,
      );
      stub.uploads.set("left", { key: OBJECT, parts: new Map() });
      stub.objects.set(OBJECT, new Uint8Array(1));
      const backups = yield* BackupStore;
      const failed = yield* Effect.flip(backups.remove(s3(stub), KEY));
      assert.include(failed.message, "SlowDown");
      reply = s3Error(403, "AccessDenied");
      yield* backups.remove(s3(stub), KEY);
      assert.strictEqual(stub.objects.size, 0);
    }).pipe(Effect.scoped, Effect.provide(store)),
  );

  it.live("keeps no slot of an upload interrupted at any point while it takes one", () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      const { seen, tamper } = counting((_call, answer) =>
        Effect.suspend(() =>
          seen.now === PARTS_IN_FLIGHT ? Deferred.succeed(full, undefined) : Effect.void,
        ).pipe(Effect.andThen(Deferred.await(full)), Effect.andThen(answer)),
      );
      const stub = yield* stubServerWith(tamper);
      const backups = yield* BackupStore;
      const interruptAt = Effect.fnUntraced(function* (steps: number) {
        const buffered = yield* Deferred.make<void>();
        const waiting = Stream.concat(
          Stream.succeed(new Uint8Array(1)),
          Stream.fromEffect(Effect.andThen(Deferred.succeed(buffered, undefined), Effect.never)),
        );
        const upload = yield* Effect.forkChild(
          backups
            .put(s3(stub), KEY, waiting)
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
        );
        for (let step = 0; step < steps; step += 1) yield* Effect.yieldNow;
        yield* Fiber.interrupt(upload);
        return yield* Deferred.isDone(buffered);
      });
      // Interrupt a fresh upload at each yield. Once it asks for the second chunk,
      // it holds the slot and waits forever, so all later interruptions are identical.
      let buffered = false;
      for (let steps = 0; steps < 600 && !buffered; steps += 1) {
        buffered = yield* interruptAt(steps);
      }
      assert.isTrue(buffered, "the interruption sweep reached a held slot");
      const after = yield* backups
        .put(s3(stub), KEY, bodyOf(PARTS_IN_FLIGHT).stream)
        .pipe(Effect.timeoutOption("10 seconds"));
      assert.isTrue(Option.isSome(after), "a slot was never given back");
      assert.strictEqual(seen.peak, PARTS_IN_FLIGHT);
    }).pipe(Effect.scoped, Effect.provide(patient)),
  );

  it.live("reuses its connections, and outlives one the bucket closed while it was idle", () =>
    Effect.gen(function* () {
      let parts = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (partIn(call) === 0) return answer;
        parts += 1;
        // What a client sees of a pooled connection closed under its next request.
        return parts === 6 ? Effect.undefined : answer;
      });
      const reach = [stub.endpoint];
      // A part that times out drops its connection: on a busy machine, one second is too short.
      const unhurried = { ...limits, requestTimeout: Duration.seconds(30) };
      const reusing = layerWith(unhurried, S3Reach.make(reach)).pipe(
        Layer.provide(S3Reach.httpClient(reach)),
      );
      const body = bodyOf(10);
      yield* Effect.gen(function* () {
        const backups = yield* BackupStore;
        const written = yield* backups.put(s3(stub), KEY, body.stream);
        yield* backups.verify(s3(stub), KEY, written);
      }).pipe(Effect.provide(reusing));
      assert.strictEqual(sha256Hex(stub.objects.get(OBJECT) ?? ""), sha256Hex(body.bytes));
      assert.isAbove(stub.requests.length, 14);
      // One for each slot, and one for the connection that was dropped.
      assert.isAtMost(stub.connections.opened, PARTS_IN_FLIGHT + 1);
    }).pipe(Effect.scoped),
  );

  it.live("opens a download again after a failure that passes", () =>
    Effect.gen(function* () {
      let opened = 0;
      const stub = yield* stubServerWith((call, answer) => {
        if (call.method !== "GET") return answer;
        opened += 1;
        return opened === 1 ? Effect.succeed(s3Error(503, "SlowDown")) : answer;
      });
      stub.objects.set(OBJECT, new TextEncoder().encode("archive"));
      const backups = yield* BackupStore;
      const text = yield* backups.get(s3(stub), KEY).pipe(Stream.decodeText(), Stream.mkString);
      assert.strictEqual(text, "archive");
    }).pipe(Effect.scoped, Effect.provide(store)),
  );
});
