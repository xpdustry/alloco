import { type Events, FileMode, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import { assert } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as Commit from "./Commit.ts";
import * as FailpointsControl from "./FailpointsControl.ts";
import * as KeyRing from "./KeyRing.ts";
import * as ReadDb from "./ReadDb.ts";
import { ReadSql } from "./ReadSql.ts";
import { migrationsThrough } from "./Schema.ts";
import * as Secrets from "./Secrets.ts";
import * as WriteDb from "./WriteDb.ts";
import { type Tx, WriteSql } from "./WriteSql.ts";

export const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, Reactivity.layer);

// Prefer RAM-backed `/dev/shm` so `PRAGMA synchronous = FULL` does not stall tests on disk.
const tempDirectory = Effect.fnUntraced(function* (fs: FileSystem.FileSystem) {
  const shm = yield* fs.access("/dev/shm", { writable: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  return shm ? "/dev/shm" : undefined;
});

export const dataDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* tempDirectory(fs);
  return yield* fs.makeTempDirectoryScoped({
    prefix: "alloco-store-",
    ...(directory === undefined ? {} : { directory }),
  });
});

export const databaseFile = (directory: string) => `${directory}/alloco.db`;
export const keyFile = (directory: string) => `${directory}/master.key`;

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

/** Runs the migrations up to `id` that the database file in `directory` has not run yet. */
const migrateThrough = (directory: string, id: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqliteClient.make({ filename: databaseFile(directory) });
      yield* SqliteMigrator.run({ loader: migrationsThrough(id) }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    }),
  ).pipe(Effect.orDie);

/** What `builtThrough` left, by `id`: each is built once per worker, in one run of the migrator. */
const built = new Map<number, Uint8Array>();

/** A database file in `directory` that the migrations up to `id` built, as that build left it. */
export const builtThrough = Effect.fn("TestStore.builtThrough")(function* (
  directory: string,
  id: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const before = built.get(id);
  // As the store makes it: private, whatever the umask.
  yield* fs.writeFile(databaseFile(directory), before ?? new Uint8Array(), {
    mode: PRIVATE_FILE,
  });
  yield* fs.chmod(databaseFile(directory), PRIVATE_FILE);
  if (before !== undefined) return;
  yield* migrateThrough(directory, id);
  // Closing its last connection moved the WAL into the file, which is whole on its own.
  const bytes = yield* fs.readFile(databaseFile(directory));
  built.set(id, bytes);
});

let migrated: Uint8Array | undefined;

const template = Effect.suspend(() =>
  migrated === undefined
    ? Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const directory = yield* dataDir;
          yield* Layer.build(WriteDb.layer({ filename: databaseFile(directory) })).pipe(
            Effect.scoped,
          );
          const bytes = yield* fs.readFile(databaseFile(directory));
          migrated = bytes;
          return bytes;
        }),
      )
    : Effect.succeed(migrated),
);

// Copy a once-per-worker migrated template DB to skip ~20 ms of schema DDL per test,
// then stamp a fresh installation id so concurrent labs in one worker never collide on engine labels.
const writeLayer = (directory: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = databaseFile(directory);
      const created = (yield* fs.exists(directory)) && !(yield* fs.exists(file));
      if (created) {
        const bytes = yield* template;
        yield* fs.writeFile(file, bytes, { flag: "wx", mode: PRIVATE_FILE });
      }
      const write = WriteDb.layer({ filename: file });
      if (!created) return write;
      return Layer.effectDiscard(
        Effect.gen(function* () {
          const db = yield* WriteDb.WriteDb;
          const id = yield* Ids.random("ins");
          yield* db.sql`UPDATE installation SET id = ${id} WHERE singleton = 1`;
        }).pipe(Effect.orDie),
      ).pipe(Layer.provideMerge(write));
    }).pipe(Effect.orDie),
  );

export const database = (
  directory: string,
  events: Layer.Layer<EventBus.EventBus> = EventBus.layer(),
) =>
  Commit.layer.pipe(
    Layer.provideMerge(ReadDb.layer),
    Layer.provideMerge(writeLayer(directory)),
    Layer.provideMerge(FailpointsControl.layer),
    Layer.provide(events),
  );

export const layer = (directory: string) =>
  Secrets.layer.pipe(
    Layer.provideMerge(KeyRing.layer({ path: keyFile(directory) })),
    Layer.provideMerge(database(directory)),
  );

/**
 * What holds in every committed state, mid-crash included: no dangling foreign key, and no
 * `operation_locks` row (which also holds the unit's budget) left behind by an operation that
 * ended. `needs_attention` keeps its locks on purpose until a person retries or abandons it.
 */
const invariants = (readDb: ReadDb.ReadDb["Service"]) =>
  readDb
    .read(
      ReadSql.use((sql) =>
        Effect.all(
          {
            danglingKeys: sql`PRAGMA foreign_key_check`.values,
            strandedLocks: sql`
              SELECT l.resource_key, o.id, o.state FROM operation_lock l
              JOIN operation o ON o.id = l.operation_id
              WHERE o.state NOT IN ('running', 'needs_attention')
            `.values,
          },
          { concurrency: 1 },
        ),
      ),
    )
    .pipe(
      Effect.map((found) =>
        assert.deepStrictEqual(found, { danglingKeys: [], strandedLocks: [] }, "store invariants"),
      ),
      // Ignore StoreError when a test intentionally corrupted the database file.
      Effect.catchTags({ StoreError: () => Effect.void }),
      Effect.orDie,
    );

/** Builds `store`, runs `effect` in it, then checks `invariants` if it passed and `store` has a `ReadDb`. */
export const boot =
  <ROut, E2, RIn>(store: Layer.Layer<ROut, E2, RIn>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    store.pipe(
      Layer.build,
      Effect.flatMap((context) =>
        Effect.provideContext(
          Effect.tap(effect, () =>
            Effect.flatMap(Effect.serviceOption(ReadDb.ReadDb), (readDb) =>
              Option.isSome(readDb) ? invariants(readDb.value) : Effect.void,
            ),
          ),
          context,
        ),
      ),
      Effect.scoped,
    );

/** Runs `statement` in a commit of its own. */
export const write = <A, E>(statement: Effect.Effect<A, E, Tx>) =>
  Effect.flatMap(Commit.CommitCoordinator, (commits) =>
    commits.commit(Effect.as(statement, { result: undefined })),
  );

export const recording = (
  onEvents: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>,
) => Layer.mock(EventBus.EventBus)({ bootEpoch: "recording", publish: onEvents });

export const draft = (
  type: "rights.changed" | "resource.deleted" | "capabilities.invalidated",
  resourceId: string,
): Events.EventDraft => ({
  type,
  at: DateTime.makeUnsafe(0),
  scope: "node",
  resourceId,
  revision: null,
  data: {},
});

const decodeCount = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ count: Schema.Int })]),
);

/** What is durable: how many organisations, and the last event sequence handed out. */
export const durable = Effect.gen(function* () {
  const readDb = yield* ReadDb.ReadDb;
  const snapshot = yield* readDb.snapshotRead(
    "epoch",
    ReadSql.use((sql) =>
      sql`SELECT count(*) AS count FROM organisation`.pipe(Effect.flatMap(decodeCount)),
    ),
  );
  return { organisations: snapshot.value[0].count, eventSeq: snapshot.eventSeq };
});

/** Commits one organisation named `name`, with an event of its own. */
export const addOrganisation = Effect.fn("addOrganisation")(function* (name: string) {
  const commits = yield* Commit.CommitCoordinator;
  const id = yield* Ids.make("org");
  return yield* commits.commit(
    Effect.as(insertOrganisation(id, name), {
      result: undefined,
      events: [draft("resource.deleted", id)],
    }),
  );
});

export const insertOrganisation = (id: string, name: string) =>
  WriteSql.use(
    (sql) => sql`
      INSERT INTO organisation
        (id, name, budget_cpu_millis, budget_memory_bytes, budget_disk_bytes, created_at, updated_at)
      VALUES (${id}, ${name}, 0, 0, 0, 0, 0)
    `,
  );
