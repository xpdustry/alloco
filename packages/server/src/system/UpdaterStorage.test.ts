import * as BunSqlite from "bun:sqlite";

import * as Driver from "@alloco/core/machines/Driver.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import { Latch } from "@alloco/core/machines/TestMachines.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as UpdaterStorage from "./UpdaterStorage.ts";

const ID = "update";
const first = { tries: 0, until: 3_600_000 };
const open = { Trying: () => Effect.succeed({ _tag: "Open" } as const) };

/** Asserts that `effect` stops for `reason`. */
const stops = <A, R>(effect: Effect.Effect<A, Driver.Stopped, R>, reason: string) =>
  Effect.map(Effect.exit(effect), (exit) => {
    const stopped = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
    assert.strictEqual(Option.getOrUndefined(stopped)?.reason, reason);
  });

const record = (revision: number, write: string): Driver.Stored => ({
  revision,
  write,
  holder: 1,
  owner: "someone",
  moves: revision,
  state: { _tag: "Trying", ...first },
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-machine-" });
  const storage = yield* UpdaterStorage.make(dir);
  const driver = yield* Driver.make(Latch, {
    store: Driver.store(storage),
    holder: 1,
    work: open,
  });
  const file = (name: string) => fs.readFileString(`${dir}/${ID}.${name}`);
  return { fs, dir, storage, driver, file };
});

layer(Layer.mergeAll(Host.layer(), BunFileSystem.layer), { buildPerTest: true })(
  "UpdaterStorage",
  (it) => {
    it.effect("keeps a record in a file, with a receipt that names the write it holds", () =>
      Effect.gen(function* () {
        const { dir, driver, file } = yield* setup;
        yield* driver.start(ID, first);
        const moved = yield* driver.step(ID);
        assert.strictEqual(moved._tag, "Moved");
        const stored = yield* file("json");
        const receipt = yield* file("receipt");
        assert.include(stored, `"write":"${receipt}"`);
        assert.include(stored, `"revision":1`);

        // Another process finds it, and takes it for its own before it does anything.
        const later = yield* UpdaterStorage.make(dir);
        const next = yield* Driver.make(Latch, {
          store: Driver.store(later),
          holder: 2,
          work: open,
        });
        const read = yield* next.read(ID);
        assert.deepStrictEqual(read, { _tag: "Opened", tries: 1 });
      }).pipe(Effect.scoped),
    );

    it.effect("lets nobody act on a record without its receipt, and writes it again in full", () =>
      Effect.gen(function* () {
        const { fs, dir, driver, file } = yield* setup;
        yield* driver.start(ID, first);
        const before = yield* file("receipt");
        // What a power cut leaves when the record was renamed and its receipt was not written yet.
        yield* fs.writeFileString(`${dir}/${ID}.receipt`, "an-older-write");
        yield* stops(driver.read(ID), "unconfirmed");
        yield* fs.remove(`${dir}/${ID}.receipt`);
        yield* stops(driver.read(ID), "unconfirmed");
        const moved = yield* driver.step(ID);
        assert.strictEqual(moved._tag, "Moved");
        const after = yield* file("receipt");
        assert.notStrictEqual(after, before);
        const read = yield* driver.read(ID);
        assert.deepStrictEqual(read, { _tag: "Opened", tries: 1 });
      }).pipe(Effect.scoped),
    );

    it.effect("writes only over the exact record it expects, one writer at a time", () =>
      Effect.gen(function* () {
        const { storage, file } = yield* setup;
        const started = { _tag: "Started" } as const;
        const racing = ["a", "b", "c", "d"].map((write) =>
          storage.apply({ id: ID, expected: null, next: record(0, write), cause: started }),
        );
        // The lock is tried again after a real wait.
        const landed = yield* TestClock.withLive(Effect.all(racing, { concurrency: "unbounded" }));
        assert.strictEqual(landed.filter((won) => won).length, 1);
        const winner = yield* file("receipt");
        const stored = yield* file("json");
        assert.include(stored, `"write":"${winner}"`);

        const stale = { id: ID, expected: "not-it", next: record(1, "e"), cause: started };
        const refused = yield* storage.apply(stale);
        const gone = yield* storage.confirm(ID, record(0, "not-it"));
        const kept = yield* storage.confirm(ID, record(0, winner));
        assert.deepStrictEqual([refused, gone, kept], [false, false, true]);
        const receipt = yield* file("receipt");
        assert.strictEqual(receipt, winner);
      }).pipe(Effect.scoped),
    );
  },
);

/** Counts what it is sent. One `Crash` must count once, in its state and in the rows beside it. */
const Counter = Machine.define({
  id: "Counter",
  initial: "Active",
  signals: { Crash: {}, Ping: {} },
  states: { Active: { about: "it runs", waits: "a signal", data: { n: Schema.Int } } },
  on: {
    Active: {
      Crash: { to: "Active", data: (state) => ({ n: state.n + 1 }) },
      Ping: { to: "Active", data: (state) => state },
    },
  },
});

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeUnknownEffect(Json);
const decodeJson = Schema.decodeUnknownEffect(Json);
const Row = Schema.Struct({
  revision: Schema.Int,
  write: Schema.String,
  holder: Schema.Int,
  owner: Schema.String,
  moves: Schema.Int,
  state: Schema.String,
});
const decodeRow = Schema.decodeUnknownEffect(Schema.NullOr(Row));

/**
 * Records in SQLite, with a row in `audit` for every move, written in the transaction of the
 * move. `afterMove` runs once the first move is committed, and its answer is lost.
 */
const sqlite = (
  database: BunSqlite.Database,
  afterMove: Array<Effect.Effect<unknown, Driver.Stopped>>,
) => {
  database.run(
    "create table if not exists record (id text primary key, revision integer, write text, holder integer, owner text, moves integer, state text)",
  );
  database.run("create table if not exists audit (id text, branch text)");
  const change = database.transaction(
    (id: string, expected: string | null, next: Driver.Stored, state: string, branch?: string) => {
      const values = [next.revision, next.write, next.holder, next.owner, next.moves, state, id];
      const written =
        expected === null
          ? database.run(
              "insert or ignore into record (revision, write, holder, owner, moves, state, id) values (?, ?, ?, ?, ?, ?, ?)",
              values,
            )
          : database.run(
              "update record set revision = ?, write = ?, holder = ?, owner = ?, moves = ?, state = ? where id = ? and write = ?",
              [...values, expected],
            );
      if (written.changes === 0) return false;
      if (branch !== undefined) database.run("insert into audit values (?, ?)", [id, branch]);
      return true;
    },
  );
  const found = Effect.fnUntraced(function* (id: string) {
    const raw = database.query("select * from record where id = ?").get(id);
    const row = yield* decodeRow(raw);
    if (row === null) return Option.none<Driver.Found>();
    const state = yield* decodeJson(row.state);
    return Option.some({ ...row, state, durable: true });
  });
  const storage: Driver.Storage<Schema.SchemaError | string> = {
    read: found,
    apply: Effect.fnUntraced(function* ({ id, expected, next, cause }) {
      const state = yield* encodeJson(next.state);
      const branch = cause._tag === "Moved" ? cause.branch : undefined;
      const landed: boolean = change.immediate(id, expected, next, state, branch);
      const hook = landed && branch !== undefined ? afterMove.shift() : undefined;
      if (hook === undefined) return landed;
      yield* Effect.ignore(hook);
      return yield* Effect.fail("the answer was lost after the commit");
    }),
    // A commit that answered is on disk: a record that is still there needs nothing written.
    confirm: (id, kept) =>
      Effect.map(found(id), (now) => Option.getOrUndefined(now)?.write === kept.write),
  };
  return storage;
};

describe("a storage that changes other rows with the state", () => {
  it.effect("applies a move and its rows once, also when the answer is lost", () =>
    Effect.gen(function* () {
      const database = new BunSqlite.Database(":memory:");
      const afterMove: Array<Effect.Effect<unknown, Driver.Stopped>> = [];
      const store = Driver.store(sqlite(database, afterMove));
      const one = yield* Driver.make(Counter, { store, holder: 1, work: {} });
      const other = yield* Driver.make(Counter, { store, holder: 1, work: {} });
      yield* one.start(ID, { n: 0 });
      afterMove.push(other.send(ID, { _tag: "Ping" }));
      yield* stops(one.send(ID, { _tag: "Crash" }), "store");
      const state = yield* one.read(ID);
      assert.deepStrictEqual(state, { _tag: "Active", n: 1 });
      const audit = database.query("select branch from audit order by rowid").values();
      assert.deepStrictEqual(audit, [["Active/Crash/0"], ["Active/Ping/0"]]);
      database.close();
    }),
  );
});
