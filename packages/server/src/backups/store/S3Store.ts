import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { type ObjectInfo, prefixed } from "./BackupDestination.ts";
import { BackupStoreError } from "./BackupStoreErrors.ts";
import * as S3Reach from "./S3Reach.ts";
import {
  type S3,
  readHeaders,
  readXml,
  type Limits,
  targetOf,
  fullKey,
  type Call,
  infoOf,
  makeS3Requests,
} from "./S3Requests.ts";
import { parseListing } from "./S3Responses.ts";
import { makeS3Uploads } from "./S3Uploads.ts";

export const make = Effect.fn("S3Store.make")(function* (
  overrides: Partial<Limits> = {},
  reach: S3Reach.Reach = S3Reach.make([]),
) {
  const {
    send,
    bucketMissing,
    stat,
    limits,
    request,
    scopedClient,
    failure,
    accepted,
    unanswered,
    timeoutOf,
    retried,
  } = yield* makeS3Requests({ overrides, reach });
  const { listUploads, abortUpload, put, sweepUploads } = yield* makeS3Uploads({
    reach,
    send,
    bucketMissing,
    stat,
    limits,
  });

  const get = (destination: S3, key: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const object = yield* fullKey(destination, key);
        const target = yield* targetOf(reach, destination, object);
        const call: Call = { method: "GET" };
        const response = yield* request(destination, target, call).pipe(
          Effect.flatMap((built) => scopedClient.execute(built)),
          Effect.catchTags({ HttpClientError: (error) => Effect.fail(failure("get", key)(error)) }),
          Effect.flatMap((raw) => accepted("get", key, raw)),
          unanswered("get", key, timeoutOf(call)),
          (opening) => retried(opening, timeoutOf(call)),
        );
        return response.stream.pipe(
          Stream.mapError(failure("get", key)),
          Stream.timeoutOrElse({
            duration: limits.idleTimeout,
            orElse: () =>
              Stream.fail(
                BackupStoreError.make({
                  operation: "get",
                  key,
                  detail: `the download stalled for ${Duration.format(limits.idleTimeout)}`,
                }),
              ),
          }),
        );
      }),
    );

  const head = (destination: S3, key: string) =>
    Effect.map(
      stat(destination, key),
      Option.map((headers) => infoOf(key, headers)),
    );

  const remove = Effect.fn("S3Store.remove")(function* (destination: S3, key: string) {
    const object = yield* fullKey(destination, key);
    const target = yield* targetOf(reach, destination, object);
    // `sweepUploads` goes by the node's records, and the caller forgets this key's once it is
    // removed. So a failure that may pass fails the removal, to be tried again. A bucket that
    // refuses to list or abort uploads still gets its object removed.
    yield* listUploads(destination, object).pipe(
      Effect.flatMap((pending) =>
        Effect.forEach(
          Arr.filter(pending, (upload) => upload.key === object),
          (upload) => abortUpload(destination, key, object, upload.id),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.catchTags({
        BackupStoreError: (error) =>
          error.transient === true
            ? Effect.fail(error)
            : Effect.logWarning("the bucket kept a backup's unfinished uploads", error),
      }),
    );
    yield* send("delete", key, destination, target, { method: "DELETE" }, readHeaders).pipe(
      Effect.catchTags({ BackupNotFound: () => Effect.void }),
    );
  });

  const list = Effect.fn("S3Store.list")(function* (destination: S3, prefix = "") {
    const target = yield* targetOf(reach, destination, "");
    const base = prefixed(destination.prefix, prefix);
    const found: Array<ObjectInfo> = [];
    let token: string | undefined;
    do {
      const query: Array<readonly [string, string]> = [
        ["list-type", "2"],
        ["prefix", base],
      ];
      if (token !== undefined) query.push(["continuation-token", token]);
      const body = yield* send(
        "list",
        base,
        destination,
        target,
        { method: "GET", query },
        readXml,
      ).pipe(Effect.catchTags({ BackupNotFound: bucketMissing }));
      const page = parseListing(body, prefixed(destination.prefix, "").length);
      found.push(...page.objects);
      token = page.next;
    } while (token !== undefined);
    const listed: ReadonlyArray<ObjectInfo> = found;
    return listed;
  });

  return { put, get, head, remove, list, sweepUploads };
});
