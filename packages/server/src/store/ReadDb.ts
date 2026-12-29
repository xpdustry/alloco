import { Events } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ReadSql, reader } from "./ReadSql.ts";
import * as Rows from "./Rows.ts";
import * as Sqlite from "./Sqlite.ts";
import { mapSqlError, refineSqlError } from "./StoreErrors.ts";
import { WriteDb } from "./WriteDb.ts";

const EventSeqRow = Schema.Struct({ event_seq: Schema.Int });

const make = Effect.gen(function* () {
  const { filename } = yield* WriteDb;
  const sql = yield* Sqlite.open(filename, { readonly: true }).pipe(
    refineSqlError("open"),
    Sqlite.retryBusy,
  );
  const reading = Effect.provideService(ReadSql, reader(sql));

  /** Runs `body` on the read connection; with `snapshot`, all of it sees the same commit. */
  const read = <A, E>(
    body: Effect.Effect<A, E, ReadSql>,
    options?: { readonly snapshot: true },
  ) => {
    const query = body.pipe(reading, refineSqlError("read"));
    return (
      options === undefined
        ? query
        : sql.withTransaction(query).pipe(Effect.mapError(mapSqlError("read")))
    ).pipe(Sqlite.retryBusy);
  };

  /** A snapshot with the event cursor that matches it: later events are the ones it lacks. */
  const snapshotRead = <A, E>(bootEpoch: string, body: Effect.Effect<A, E, ReadSql>) =>
    read(
      Effect.gen(function* () {
        // SQLite pins a snapshot at the first read, not at BEGIN: this one, then `body`.
        const { event_seq: eventSeq } = yield* ReadSql.use(
          (sql) => sql`SELECT event_seq FROM installation WHERE singleton = 1`,
        ).pipe(Rows.one(EventSeqRow));
        const value = yield* body;
        return { cursor: Events.formatCursor(bootEpoch, eventSeq), eventSeq, value };
      }),
      { snapshot: true },
    );

  return { read, snapshotRead };
});

export class ReadDb extends Context.Service<ReadDb>()("alloco/store/ReadDb", { make }) {}

export const layer = Layer.effect(ReadDb, make);

export const installationId = ReadDb.use((readDb) =>
  readDb.read(
    ReadSql.use((sql) => sql`SELECT id FROM installation WHERE singleton = 1`).pipe(
      Rows.one(Schema.Struct({ id: Schema.String })),
    ),
  ),
).pipe(Effect.map((row) => row.id));
