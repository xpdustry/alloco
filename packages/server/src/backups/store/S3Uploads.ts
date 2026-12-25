import { Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import type { Headers } from "effect/http";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Str from "effect/String";

import { digester, type Written, type Body, streamOf, prefixed } from "./BackupDestination.ts";
import { BackupStoreError, BackupCorrupt, BackupDestinationInvalid } from "./BackupStoreErrors.ts";
import type * as S3Reach from "./S3Reach.ts";
import {
  type S3,
  readHeaders,
  readXml,
  targetOf,
  UPLOAD_GONE,
  fullKey,
  type Call,
  infoOf,
  type S3Requests,
  type Reply,
} from "./S3Requests.ts";
import { type Pending, parseUploads, s3ErrorOf, xmlField } from "./S3Responses.ts";
import { EMPTY_SHA256 } from "./S3Signature.ts";

/** S3 requires non-final parts >= 5 MiB and <= 10,000 parts; 16 MiB supports up to 160 GiB. */
export const PART_BYTES = 16 * 1024 * 1024;

/** Parts in flight over all uploads: enough to fill a 1 Gbit/s link, and at most 64 MiB buffered. */
export const PARTS_IN_FLIGHT = 4;

// Grace margin for bucket clock skew when judging abandoned multipart uploads.
const CLOCK_SKEW = Duration.hours(1);

/** How long a failed upload may spend aborting what it staged; `sweepUploads` gets the rest. */
const CLEAR_TIMEOUT = Duration.seconds(30);

/** Names the upload that wrote an object, in the object's metadata. */
const UPLOAD_HEADER = "x-amz-meta-alloco-upload";

const COMPLETED =
  /<\/(?:\w+:)?CompleteMultipartUploadResult>|<(?:\w+:)?CompleteMultipartUploadResult(?:\s[^>]*)?\/>/u;

/** Errors S3 may answer a completion with after it already sent a 200. */
const TRANSIENT_COMPLETION = /^(?:InternalError|RequestTimeout|ServiceUnavailable|SlowDown)\b/u;

interface Part {
  readonly number: number;
  readonly body: Uint8Array;
  readonly sha256: string;
}

/** A part being gathered, and the scope that holds its slot until it is uploaded. */
interface Slotted {
  readonly part: ReturnType<typeof fillingPart>;
  readonly slot: Scope.Closeable;
}

/** Gathers one part's bytes, hashing each chunk as it comes instead of 16 MiB at a stretch. */
const fillingPart = (number: number) => {
  const buffer = new Uint8Array(PART_BYTES);
  const digest = digester();
  let size = 0;
  return {
    add: (chunk: Uint8Array) => {
      const taken = chunk.subarray(0, PART_BYTES - size);
      buffer.set(taken, size);
      digest.update(taken);
      size += taken.length;
      return chunk.subarray(taken.length);
    },
    isFull: () => size === PART_BYTES,
    finish: (): Part => ({
      number,
      body: buffer.subarray(0, size),
      sha256: digest.finish().sha256,
    }),
  };
};

const tagged = (written: Written, etag: string | undefined): Written =>
  etag === undefined ? written : { ...written, etag };

interface S3UploadsDependencies {
  readonly reach: S3Reach.Reach;
  readonly send: S3Requests["send"];
  readonly bucketMissing: S3Requests["bucketMissing"];
  readonly stat: S3Requests["stat"];
  readonly limits: S3Requests["limits"];
}

export const makeS3Uploads = Effect.fnUntraced(function* ({
  reach,
  send,
  bucketMissing,
  stat,
  limits,
}: S3UploadsDependencies) {
  const slots = yield* Semaphore.make(PARTS_IN_FLIGHT);

  /** Every unfinished multipart upload whose object starts with `prefix`. */
  const listUploads = Effect.fn("S3Store.listUploads")(function* (destination: S3, prefix: string) {
    const bucket = yield* targetOf(reach, destination, "");
    const pending: Array<Pending> = [];
    let marker: { readonly key: string; readonly upload: string } | undefined;
    do {
      const query: Array<readonly [string, string]> = [
        ["uploads", ""],
        ["prefix", prefix],
      ];
      if (marker !== undefined) {
        query.push(["key-marker", marker.key], ["upload-id-marker", marker.upload]);
      }
      const body = yield* send(
        "list uploads",
        prefix,
        destination,
        bucket,
        { method: "GET", query },
        readXml,
      ).pipe(Effect.catchTags({ BackupNotFound: bucketMissing }));
      const page = parseUploads(body);
      pending.push(...page.uploads);
      marker = page.next;
    } while (marker !== undefined);
    const listed: ReadonlyArray<Pending> = pending;
    return listed;
  });

  const abortUpload = Effect.fn("S3Store.abortUpload")(function* (
    destination: S3,
    key: string,
    object: string,
    id: string,
  ) {
    const target = yield* targetOf(reach, destination, object);
    yield* send(
      "abort upload",
      key,
      destination,
      target,
      { method: "DELETE", query: [["uploadId", id]] },
      readHeaders,
    ).pipe(
      Effect.catchTags({
        BackupNotFound: () => Effect.void,
        BackupStoreError: (error) =>
          error.detail === UPLOAD_GONE ? Effect.void : Effect.fail(error),
      }),
    );
  });

  const put = Effect.fn("S3Store.put")(function* <E>(
    destination: S3,
    key: string,
    body: Body<E>,
    expectedSha256?: string,
    began: (uploadId: string) => void = () => undefined,
  ): Effect.fn.Return<Written, E | BackupStoreError | BackupCorrupt | BackupDestinationInvalid> {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    const execute = <A>(operation: string, request: Call, reply: Reply<A>) =>
      send(operation, key, destination, target, request, reply).pipe(
        Effect.catchTags({ BackupNotFound: bucketMissing }),
      );
    const digest = digester();
    let filling: Slotted | undefined;
    const identity = { [UPLOAD_HEADER]: yield* Ids.nonce };
    let begun = 0;
    let uploadId: string | undefined;

    /**
     * Settles a failed last request: its answer may be lost after the bucket stored the object. An
     * object that does not name this upload is another's, whatever its size.
     */
    const settled = (bytes: number) =>
      Effect.catch((error: BackupStoreError) =>
        stat(destination, key).pipe(
          Effect.orElseSucceed(() => Option.none<Headers.Headers>()),
          Effect.flatMap((found) =>
            Option.isSome(found) &&
            found.value[UPLOAD_HEADER] === identity[UPLOAD_HEADER] &&
            infoOf(key, found.value).bytes === bytes
              ? Effect.succeed(found.value["etag"])
              : Effect.fail(error),
          ),
        ),
      );

    const begin = Effect.fn("S3Store.beginUpload")(function* () {
      const answer = yield* execute(
        "create upload",
        { method: "POST", query: [["uploads", ""]], headers: identity },
        readXml,
      );
      const id = /<UploadId>([^<]+)<\/UploadId>/u.exec(answer)?.[1];
      if (id === undefined) {
        return yield* BackupStoreError.make({
          operation: "create upload",
          key,
          detail: "no UploadId in the response",
        });
      }
      began(id);
      uploadId = id;
      return id;
    });

    const uploadPart = Effect.fn("S3Store.uploadPart")(function* (id: string, part: Part) {
      const headers = yield* execute(
        "upload part",
        {
          method: "PUT",
          query: [
            ["partNumber", String(part.number)],
            ["uploadId", id],
          ],
          body: part.body,
          bodySha256: part.sha256,
        },
        readHeaders,
      );
      const etag = headers["etag"];
      if (etag === undefined) {
        return yield* BackupStoreError.make({
          operation: "upload part",
          key,
          detail: `part ${part.number} has no ETag`,
        });
      }
      return etag;
    });

    /** Completes the upload. Buckets may say it is gone when asked again after a lost answer. */
    const complete = Effect.fn("S3Store.completeUpload")(function* (
      id: string,
      etags: ReadonlyArray<string>,
      bytes: number,
    ) {
      const parts = Arr.join(
        Arr.map(
          etags,
          (etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`,
        ),
        "",
      );
      const call: Call = {
        method: "POST",
        query: [["uploadId", id]],
        body: new TextEncoder().encode(
          `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
        ),
      };
      return yield* execute("complete upload", call, {
        xml: (answer) => {
          // S3 can return HTTP 200 with an `<Error>` XML body on CompleteMultipartUpload failure.
          const refused = s3ErrorOf(answer);
          if (refused !== undefined) {
            return Effect.fail(
              BackupStoreError.make({
                operation: "complete upload",
                key,
                detail: refused,
                ...(TRANSIENT_COMPLETION.test(refused) ? { transient: true } : {}),
              }),
            );
          }
          // S3 sends spaces while it assembles the object; an answer cut short has only those.
          return COMPLETED.test(answer)
            ? Effect.succeed(xmlField(answer, "ETag"))
            : Effect.fail(
                BackupStoreError.make({
                  operation: "complete upload",
                  key,
                  detail: "the answer does not say the upload is complete",
                  transient: true,
                }),
              );
        },
      }).pipe(settled(bytes));
    });

    /** An upload whose `create` answer was lost has no known ID: `sweepUploads` gets it. */
    const clear = Effect.suspend(() =>
      uploadId === undefined
        ? Effect.void
        : abortUpload(destination, key, object, uploadId).pipe(
            Effect.timeoutOption(CLEAR_TIMEOUT),
            Effect.ignore,
          ),
    );

    const upload = Effect.gen(function* () {
      // Opened before `uploads`, so closed after it: no slot is free while its part still runs.
      const slotted = yield* Effect.flatMap(Effect.scope, (scope) => Scope.fork(scope));
      const uploads = yield* FiberSet.make<string, BackupStoreError>();
      const parts: Array<Fiber.Fiber<string, BackupStoreError>> = [];
      const dispatch = Effect.fnUntraced(function* ({ part: full, slot }: Slotted) {
        filling = undefined;
        const id = uploadId ?? (yield* begin());
        const sending = Effect.ensuring(
          uploadPart(id, full.finish()),
          Scope.close(slot, Exit.void),
        );
        // oxlint-disable-next-line alloco/no-raw-fork -- each part is joined before the upload returns, in the scope and span that start it.
        const part = yield* FiberSet.run(uploads, sending);
        parts.push(part);
      });
      const fill = Effect.fnUntraced(function* (chunk: Uint8Array) {
        digest.update(chunk);
        let rest = chunk;
        while (rest.length > 0) {
          if (filling === undefined) {
            const slot = yield* Scope.fork(slotted);
            yield* Scope.provide(slots.takeScoped(1), slot);
            begun += 1;
            filling = { part: fillingPart(begun), slot };
          }
          rest = filling.part.add(rest);
          if (filling.part.isFull()) yield* dispatch(filling);
        }
      });
      const sendAll = Effect.gen(function* () {
        yield* Bounded.each(streamOf(body), fill);
        const written = digest.finish();
        // Checked while the bucket still has no object to show for it.
        if (expectedSha256 !== undefined && written.sha256 !== expectedSha256) {
          return yield* BackupCorrupt.make({
            key,
            expected: expectedSha256,
            actual: written.sha256,
          });
        }
        if (uploadId === undefined) {
          const only = filling?.part.finish();
          const etag = yield* execute(
            "put",
            {
              method: "PUT",
              headers: identity,
              body: only?.body ?? new Uint8Array(0),
              bodySha256: only?.sha256 ?? EMPTY_SHA256,
            },
            readHeaders,
          ).pipe(
            Effect.map((headers) => headers["etag"]),
            settled(written.bytes),
          );
          return tagged(written, etag);
        }
        if (filling !== undefined) yield* dispatch(filling);
        const etags = yield* Fiber.joinAll(parts);
        const etag = yield* complete(uploadId, etags, written.bytes);
        return tagged(written, etag);
      });
      // The first part to fail for good ends the upload, whatever it waits on.
      return yield* Effect.raceFirst(sendAll, Effect.andThen(FiberSet.join(uploads), Effect.never));
    }).pipe(Effect.scoped);

    return yield* upload.pipe(
      Effect.timeoutOrElse({
        duration: limits.uploadTimeout,
        orElse: () =>
          Effect.fail(
            BackupStoreError.make({
              operation: "put",
              key,
              detail: `the bucket upload ran past ${Duration.format(limits.uploadTimeout)}`,
            }),
          ),
      }),
      Effect.onError(() => clear),
    );
  });

  /**
   * Lists and aborts abandoned multipart uploads under the destination prefix: either started and
   * finished by this process (`dead`), or owned by this node (`owns`), idle (`!busy`), and older
   * than `uploadTimeout + CLOCK_SKEW`.
   */
  const sweepUploads = Effect.fn("S3Store.sweepUploads")(function* (
    destination: S3,
    claims: {
      readonly dead: (uploadId: string) => boolean;
      readonly busy: (key: string) => boolean;
      readonly owns: (key: string) => boolean;
    },
  ) {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const staleBefore =
      now - Duration.toMillis(limits.uploadTimeout) - Duration.toMillis(CLOCK_SKEW);
    const base = prefixed(destination.prefix, "");
    const pending = yield* listUploads(destination, base);
    const swept: Array<string> = [];
    for (const upload of pending) {
      if (!Str.startsWith(base)(upload.key)) continue;
      const key = Str.slice(base.length)(upload.key);
      const abandoned =
        claims.dead(upload.id) ||
        (claims.owns(key) &&
          !claims.busy(key) &&
          upload.initiated !== undefined &&
          upload.initiated < staleBefore);
      if (!abandoned) continue;
      yield* abortUpload(destination, key, upload.key, upload.id);
      swept.push(key);
    }
    return { swept, listed: Arr.map(pending, (upload) => upload.id) };
  });

  return { listUploads, abortUpload, put, sweepUploads };
});
