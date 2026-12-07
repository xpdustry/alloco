/**
 * What a commit leaves on disk when things go wrong: a full disk, a defective hook, a long busy
 * spell, and a write-ahead log that must not stay at its peak. (The real SIGKILL sweep lives in
 * `Durability.crash.test.ts`.)
 */
import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "./Commit.ts";
import { StoreBusy } from "./Errors.ts";
import { ReadDb } from "./ReadDb.ts";
import { WAL_SIZE_LIMIT_BYTES } from "./Schema.ts";
import * as TestStore from "./TestStore.ts";
import { WriteDb } from "./WriteDb.ts";

const decodePageCount = Schema.decodeUnknownEffect(Schema.Tuple([Schema.Tuple([Schema.Int])]));
const decodeCount = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ count: Schema.Int })]),
);

/** What is durable: how many organisations, and the last event sequence handed out. */
const durable = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const snapshot = yield* readDb.snapshotRead(
    "epoch",
    SqlClient.SqlClient.use((sql) =>
      sql`SELECT count(*) AS count FROM organisations`.pipe(Effect.flatMap(decodeCount)),
    ),
  );
  return { organisations: snapshot.value[0].count, eventSeq: snapshot.eventSeq };
});

const addOrganisation = Effect.fn("addOrganisation")(function* (name: string) {
  const commits = yield* CommitCoordinator;
  const id = yield* Ids.make("org");
  return yield* commits.commit(
    Effect.as(TestStore.insertOrganisation(id, name), {
      result: undefined,
      events: [TestStore.draft("resource.deleted", id)],
    }),
  );
});

layer(TestStore.platform, { buildPerTest: true, concurrent: true })("store durability", (it) => {
  it.effect("a full disk fails the commit whole, and the next write lands once there is room", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const published = yield* Ref.make(0);
      const store = TestStore.database(
        directory,
        TestStore.recording((events) => Ref.update(published, (n) => n + events.length)),
      );
      yield* TestStore.boot(store)(
        Effect.gen(function* () {
          const { sql } = yield* WriteDb;
          const commits = yield* CommitCoordinator;
          const id = yield* Ids.make("org");
          yield* sql.unsafe("CREATE TABLE fill (payload BLOB)");
          const [[pages]] = yield* sql
            .unsafe("PRAGMA page_count")
            .values.pipe(Effect.flatMap(decodePageCount));
          yield* sql.unsafe(`PRAGMA max_page_count = ${pages}`);
          const full = yield* commits
            .commit(
              Effect.gen(function* () {
                yield* TestStore.insertOrganisation(id, "full");
                yield* sql.unsafe("INSERT INTO fill VALUES (zeroblob(1048576))");
                return { result: undefined, events: [TestStore.draft("resource.deleted", id)] };
              }),
            )
            .pipe(Effect.exit);
          const afterFull = yield* durable;
          assert.deepStrictEqual(afterFull, { organisations: 0, eventSeq: 0 });
          const publishedAfterFull = yield* Ref.get(published);
          assert.strictEqual(publishedAfterFull, 0);
          if (Exit.isSuccess(full)) return assert.fail("a commit succeeded on a full database");
          assert.deepStrictEqual(
            full.cause.reasons.map((reason) =>
              reason._tag === "Fail" ? reason.error._tag : reason._tag,
            ),
            ["StoreFull"],
            Cause.pretty(full.cause),
          );
          yield* sql.unsafe("PRAGMA max_page_count = 1073741823");
          yield* addOrganisation("room");
          const afterRoom = yield* durable;
          assert.deepStrictEqual(afterRoom, { organisations: 1, eventSeq: 1 });
        }),
      );
    }),
  );

  it.effect("a defective event hook fails neither its durable commit nor the next one", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const store = TestStore.database(
        directory,
        TestStore.recording(() => Effect.die("publish broke")),
      );
      yield* TestStore.boot(store)(
        Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          const first = yield* Effect.exit(addOrganisation("kept"));
          assert.isTrue(Exit.isSuccess(first), String(first));
          const second = yield* Effect.exit(addOrganisation("next"));
          assert.isTrue(Exit.isSuccess(second), String(second));
          const state = yield* durable;
          assert.deepStrictEqual(state, { organisations: 2, eventSeq: 2 });
          const published = yield* commits.whenPublished(() => true);
          assert.isTrue(published);
        }),
      );
    }),
  );

  it.effect("a writer kept busy for six retries still lands, and gives up on the seventh", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* TestStore.boot(TestStore.database(directory))(
        Effect.gen(function* () {
          const writeDb = yield* WriteDb;
          const busyFor = Effect.fn("busyFor")(function* (times: number) {
            const attempts = yield* Ref.make(0);
            const attempt = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
              Effect.flatMap((n) =>
                n <= times ? Effect.fail(StoreBusy.make({ operation: "test" })) : Effect.void,
              ),
            );
            const fiber = yield* writeDb.retryBusy(attempt).pipe(Effect.exit, Effect.forkChild);
            yield* TestClock.adjust("1 minute");
            const exit = yield* Fiber.join(fiber);
            const tried = yield* Ref.get(attempts);
            return { landed: Exit.isSuccess(exit), attempts: tried };
          });
          const sixTimes = yield* busyFor(6);
          const sevenTimes = yield* busyFor(7);
          assert.deepStrictEqual(sixTimes, { landed: true, attempts: 7 });
          assert.deepStrictEqual(sevenTimes, { landed: false, attempts: 7 });
        }),
      );
    }),
  );

  it.effect("cuts the write-ahead log back to its limit once a large commit is checkpointed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const wal = `${TestStore.databaseFile(directory)}-wal`;
      const walSize = fs.stat(wal).pipe(Effect.map((info) => Number(info.size)));
      yield* TestStore.boot(TestStore.database(directory))(
        Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          // One transaction larger than the limit grows the log past it.
          yield* commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.andThen(
                sql.unsafe("CREATE TABLE bulk (payload BLOB)"),
                sql.unsafe(`INSERT INTO bulk VALUES (zeroblob(${WAL_SIZE_LIMIT_BYTES + 4096}))`),
              ),
            ).pipe(Effect.as({ result: undefined })),
          );
          const peak = yield* walSize;
          assert.isAbove(peak, WAL_SIZE_LIMIT_BYTES);
          // The automatic checkpoint folded it in; the next write starts the log over, cut back.
          yield* addOrganisation("after");
          const settled = yield* walSize;
          assert.isAtMost(settled, WAL_SIZE_LIMIT_BYTES);
        }),
      );
    }),
  );
});
