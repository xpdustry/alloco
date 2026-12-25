import { Events } from "@alloco/contract";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Reactivity } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { SPAN_ATTRIBUTES } from "./Preflight.ts";
import { ReadSql, reader } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";
import * as StoreSchema from "./Schema.ts";
import {
  fromSqlError,
  mapSqlError,
  refineSqlError,
  type StoreFailure,
  type WithoutSqlError,
} from "./StoreErrors.ts";
import { BUSY_TIMEOUT_MILLIS, WriteDb } from "./WriteDb.ts";

interface Snapshot<A> {
  readonly cursor: Events.Cursor;
  readonly eventSeq: number;
  readonly value: A;
}

type ReadBody<A, E> = Effect.Effect<A, E, ReadSql>;

interface Shape {
  readonly read: <A, E>(
    body: ReadBody<A, E>,
    options?: { readonly snapshot: true },
  ) => Effect.Effect<A, WithoutSqlError<E> | StoreFailure>;
  /** Runs `body` inside a single read transaction and returns the event cursor matching that snapshot. */
  readonly snapshotRead: <A, E>(
    bootEpoch: string,
    body: ReadBody<A, E>,
  ) => Effect.Effect<Snapshot<A>, WithoutSqlError<E> | StoreFailure>;
}

export class ReadDb extends Context.Service<ReadDb, Shape>()("alloco/store/ReadDb") {}

const EventSeqRow = Schema.Struct({ event_seq: Schema.Int });

const make = Effect.gen(function* () {
  const writeDb = yield* WriteDb;
  const sql = yield* SqliteClient.make({
    filename: writeDb.filename,
    readonly: true,
    busyTimeout: BUSY_TIMEOUT_MILLIS,
    spanAttributes: SPAN_ATTRIBUTES,
  }).pipe(
    Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
    Effect.mapError(fromSqlError("open")),
    writeDb.retryBusy,
  );

  const foreignKeys = StoreSchema.connectionPragmas[0];
  yield* sql.unsafe(foreignKeys).pipe(Effect.mapError(fromSqlError("open")));

  const reading = Effect.provideService(ReadSql, reader(sql));

  const read: Shape["read"] = (body, options) => {
    const query = body.pipe(reading, refineSqlError("read"));
    return (
      options?.snapshot === true
        ? sql.withTransaction(query).pipe(Effect.mapError(mapSqlError("read")))
        : query
    ).pipe(writeDb.retryBusy);
  };

  const snapshotRead: Shape["snapshotRead"] = (bootEpoch, body) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          // SQLite WAL pins a read snapshot on the first table read, not on BEGIN; reading `event_seq` first aligns the cursor with `body`.
          const { event_seq: eventSeq } =
            yield* sql`SELECT event_seq FROM installation WHERE singleton = 1`.pipe(
              Rows.one(EventSeqRow),
            );
          const value = yield* body.pipe(reading, refineSqlError("snapshotRead"));
          return { cursor: Events.formatCursor(bootEpoch, eventSeq), eventSeq, value };
        }),
      )
      .pipe(Effect.mapError(mapSqlError("snapshotRead")), writeDb.retryBusy);

  return ReadDb.of({ read, snapshotRead });
});

export const layer = Layer.effect(ReadDb, make);

export const installationId = ReadDb.use((readDb) =>
  readDb.read(
    ReadSql.use((sql) => sql`SELECT id FROM installation WHERE singleton = 1`).pipe(
      Rows.one(Schema.Struct({ id: Schema.String })),
    ),
  ),
).pipe(Effect.map((row) => row.id));
