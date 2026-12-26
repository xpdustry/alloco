import * as BunSqlite from "bun:sqlite";

import * as Driver from "@alloco/core/machines/Driver.ts";
import * as Machine from "@alloco/core/machines/Machine.ts";
import * as Host from "@alloco/runtime/host/Host.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { assert, describe, it, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as BootGuard from "./BootGuard.ts";
import * as Before from "./TestUpdateRecord20261214.ts";
import Golden from "./TestUpdaterFormats.json" with { type: "json" };
import { initial } from "./TestUpdaterMachine.ts";
import * as UpdateRecord from "./UpdateRecord.ts";
import { begin, mayBoot, settled, stageOf, Updater } from "./UpdaterMachine.ts";
import * as UpdaterStorage from "./UpdaterStorage.ts";

const ID = UpdaterStorage.ID;
type State = Machine.State<typeof Updater>;

/** Asserts that `effect` stops for `reason`, and gives what it said. */
const stops = <A, R>(effect: Effect.Effect<A, Driver.Stopped, R>, reason: string) =>
  Effect.map(Effect.exit(effect), (exit) => {
    const stopped = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
    assert.strictEqual(Option.getOrUndefined(stopped)?.reason, reason);
    return Option.getOrUndefined(stopped)?.detail ?? "";
  });

const copied = { _tag: "Copied", backup: { database: "d", settings: "s" } } as const;
const started = { _tag: "Started" } as const;
const ready = { _tag: "Ready" } as const;
/**
 * A new version that gets ready, or one that the engine refuses to start. The copy of the
 * database is there from the hand-over until the copies are dropped, as a node reads it.
 */
const work = (good: boolean, fs: FileSystem.FileSystem, dir: string) => ({
  HandingOver: () =>
    Effect.as(Effect.orDie(fs.writeFileString(`${dir}/${UpdateRecord.DATABASE_COPY}`, "")), copied),
  Starting: () =>
    Effect.succeed(good ? started : ({ _tag: "Refused", reason: "the image is broken" } as const)),
  Awaiting: () => Effect.succeed(ready),
  Judging: () => Effect.succeed(ready),
  Settling: () => Effect.succeed({ _tag: "Stayed" } as const),
  Clearing: () =>
    Effect.as(Effect.orDie(fs.remove(`${dir}/${UpdateRecord.DATABASE_COPY}`, { force: true })), {
      _tag: "Dropped",
    } as const),
  RollingBack: () => Effect.succeed({ _tag: "Restored" } as const),
  AwaitingPrevious: () => Effect.succeed(started),
  Accepted: () => Effect.succeed({ _tag: "Recorded" } as const),
  Returned: () => Effect.succeed({ _tag: "Recorded" } as const),
  CheckingPrevious: () => Effect.succeed(ready),
});

const setup = Effect.fnUntraced(function* (good = true) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-update-" });
  const storage = yield* UpdaterStorage.make(dir);
  const driver = yield* Driver.make(Updater, {
    store: Driver.store(storage),
    holder: 1,
    work: work(good, fs, dir),
  });
  const file = (name: string) => fs.readFileString(`${dir}/${ID}.${name}`);
  /** Steps to the end, a second apart, and gives every state on the way. */
  const walk = Effect.fnUntraced(function* <E, R>(
    each: (state: State) => Effect.Effect<void, E, R>,
  ) {
    for (let steps = 0; steps < 40; steps++) {
      const done = yield* driver.step(ID);
      if (done._tag === "Final") return done.state;
      if ("state" in done) yield* each(done.state);
      yield* TestClock.adjust("1 second");
    }
    return assert.fail("the update did not end");
  });
  return { fs, dir, storage, driver, file, walk };
});

const candidate = UpdateRecord.ticketOf(initial.updateId, "candidate");
const previous = UpdateRecord.ticketOf(initial.updateId, "previous");
const lets = (state: State) => {
  const may = mayBoot(state);
  return {
    candidate: may === "candidate" || may === "any",
    previous: may === "previous" || may === "any" || may === "any but the candidate",
  };
};

layer(Layer.mergeAll(Host.layer(), BunFileSystem.layer), { buildPerTest: true })(
  "UpdaterStorage",
  (it) => {
    it.effect("writes what the release before and this one read, in every state", () =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        for (const good of [true, false]) {
          const { dir, driver, walk } = yield* setup(good);
          const readers = Effect.fnUntraced(function* (state: State) {
            seen.push(state._tag);
            const now = yield* Effect.map(UpdateRecord.read(dir), Option.getOrThrow);
            assert.strictEqual(now.stage, stageOf(state));
            assert.deepStrictEqual(
              {
                candidate: BootGuard.refusal(now, candidate) === undefined,
                previous: BootGuard.refusal(now, previous) === undefined,
              },
              lets(state),
            );
            const isSettled = yield* UpdateRecord.isSettled(dir, now);
            assert.strictEqual(isSettled, settled(state));
            if (state._tag === "Accepted") {
              // It would roll back what it reads as `running`. This one it does not touch.
              const unread = yield* Effect.flip(Before.read(dir));
              assert.include(unread.message, "is unreadable");
              return;
            }
            const before = yield* Effect.map(Before.read(dir), Option.getOrThrow);
            assert.strictEqual(before.stage, stageOf(state));
            // The release before lets any node boot once an update has ended.
            if (Before.isFinal(before.stage)) return;
            assert.deepStrictEqual(
              {
                candidate: Before.refusal(before, candidate) === undefined,
                previous: Before.refusal(before, previous) === undefined,
              },
              lets(state),
            );
          });
          yield* begin(driver, ID, initial);
          const ended = yield* walk(readers);
          yield* readers(ended);
        }
        for (const state of ["Starting", "Awaiting", "Settling", "Accepted", "Clearing", "Done"]) {
          assert.include(seen, state);
        }
        for (const state of ["RollingBack", "AwaitingPrevious", "CheckingPrevious", "RolledBack"]) {
          assert.include(seen, state);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("lets nobody act on a record without its receipt, and writes it again as it is", () =>
      Effect.gen(function* () {
        const { fs, dir, driver, file } = yield* setup();
        yield* begin(driver, ID, initial);
        const before = yield* file("json");
        // What a power cut leaves when the record was renamed and its receipt was not written yet.
        yield* fs.writeFileString(`${dir}/${ID}.receipt`, "an-older-write");
        yield* stops(driver.read(ID), "unconfirmed");
        yield* fs.remove(`${dir}/${ID}.receipt`);
        yield* stops(driver.read(ID), "unconfirmed");
        yield* TestClock.adjust("1 second");
        const moved = yield* driver.step(ID);
        assert.strictEqual(moved._tag, "Moved");
        const receipt = yield* file("receipt");
        const after = yield* file("json");
        assert.include(after, `"write":"${receipt}"`);
        assert.notStrictEqual(after, before);

        yield* fs.remove(`${dir}/${ID}.receipt`);
        const state = yield* driver.start(ID, initial);
        assert.strictEqual(state._tag, "Starting");
        const confirmed = yield* file("json");
        assert.strictEqual(confirmed, after);
      }).pipe(Effect.scoped),
    );

    it.effect("goes on with an unfinished update to the same release, and refuses any other", () =>
      Effect.gen(function* () {
        const { driver } = yield* setup();
        yield* begin(driver, ID, initial);
        // Under another ID too: what counts is what it puts on the node.
        const again = yield* begin(driver, ID, { ...initial, updateId: "u2", startedAt: 99 });
        assert.deepStrictEqual(
          [again._tag, again.updateId, again.startedAt],
          ["HandingOver", "u1", initial.startedAt],
        );
        const others = [
          { ...initial, to: { ...initial.to, image: "alloco:3" } },
          { ...initial, to: { ...initial.to, version: "3" } },
          { ...initial, to: { ...initial.to, digest: "sha256:three" } },
          { ...initial, to: { ...initial.to, gatewayImage: "gateway:3" } },
          { ...initial, to: { ...initial.to, builderImage: "builder:3" } },
          { ...initial, kind: "restart" as const },
        ];
        for (const other of others) {
          const refused = yield* Effect.flip(begin(driver, ID, other));
          assert.include(refused.message, "Update u1 to 2 has not ended");
        }
        const state = yield* driver.read(ID);
        assert.deepStrictEqual([state._tag, state.to], ["HandingOver", initial.to]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "answers the ID of an update that ended with it, and starts over it under another",
      () =>
        Effect.gen(function* () {
          const { driver, walk, file } = yield* setup();
          yield* begin(driver, ID, initial);
          yield* walk(() => Effect.void);
          const other = { ...initial.to, version: "3" };
          const done = yield* begin(driver, ID, { ...initial, to: other });
          assert.deepStrictEqual([done._tag, done.to.version], ["Done", "2"]);
          const next = yield* begin(driver, ID, { ...initial, updateId: "u2" });
          assert.deepStrictEqual([next._tag, next.updateId], ["HandingOver", "u2"]);
          const stored = yield* file("json");
          assert.include(stored, `"updateId":"u2"`);
          assert.include(stored, `"stage":"running"`);
        }).pipe(Effect.scoped),
    );

    it.effect("leaves an update of a release without the machine alone until it has ended", () =>
      Effect.gen(function* () {
        const { dir, driver } = yield* setup();
        const legacy: UpdateRecord.UpdateRecord = {
          updateId: "u0",
          stage: "awaiting_previous",
          from: initial.from,
          to: initial.to,
          imageId: initial.imageId,
          settingsFile: initial.settingsFile,
          backup: null,
          failure: "it did not start",
          startedAt: 0,
          updatedAt: 10,
        };
        yield* UpdateRecord.write(dir, legacy);
        const said = yield* stops(driver.start(ID, initial), "store");
        assert.include(said, "update u0 to 2, which a release before this one started");
        const kept = yield* UpdateRecord.read(dir);
        assert.deepStrictEqual(Option.getOrThrow(kept), legacy);
      }).pipe(Effect.scoped),
    );

    it.effect.each(["rolled_back", "done"] as const)(
      "takes an update that ended as %s in a release without the machine for one that ended",
      (stage) =>
        Effect.gen(function* () {
          const { dir, driver, file } = yield* setup();
          const legacy: UpdateRecord.UpdateRecord = {
            updateId: "u0",
            stage,
            from: initial.from,
            to: initial.to,
            imageId: initial.imageId,
            settingsFile: initial.settingsFile,
            backup: { database: "d", settings: "s" },
            failure: stage === "done" ? null : "it did not start",
            startedAt: 0,
            updatedAt: 10,
          };
          yield* UpdateRecord.write(dir, legacy);
          const before = yield* file("json");
          // The same ID again, also for another release: the update that ran under it is the answer.
          const other = { ...initial.to, version: "3" };
          const same = yield* begin(driver, ID, { ...initial, updateId: "u0", to: other });
          assert.deepStrictEqual(
            [same._tag, same.updateId, same.to.version, "failure" in same && same.failure],
            stage === "done"
              ? ["Done", "u0", "2", false]
              : ["RolledBack", "u0", "2", legacy.failure],
          );
          const after = yield* file("json");
          assert.strictEqual(after, before);
          const state = yield* begin(driver, ID, initial);
          assert.deepStrictEqual([state._tag, state.updateId], ["HandingOver", "u1"]);
        }).pipe(Effect.scoped),
    );

    /** Puts a golden record there as a later release would: with a format and fields of its own. */
    const later = Effect.fnUntraced(function* (dir: string, tag: string) {
      const fs = yield* FileSystem.FileSystem;
      const golden = Golden[1].find(({ machine }) => machine.state._tag === tag);
      assert.isDefined(golden);
      const state = { format: Updater.version + 1, _tag: "Unheard", of: "this release" };
      const text = yield* encodeJson({ ...golden, machine: { release: "2999.1.0", state } });
      yield* fs.writeFileString(`${dir}/${ID}.json`, text);
      return text;
    });

    it.effect(
      "boots who may boot from a record of a later format, and leaves the update alone",
      () =>
        Effect.gen(function* () {
          const { dir, driver, file } = yield* setup();
          const boots = [
            ["Settling", [true, false]],
            ["Accepted", [true, false]],
            ["RollingBack", [false, false]],
            ["Returned", [false, true]],
          ] as const;
          for (const [tag, may] of boots) {
            const text = yield* later(dir, tag);
            const record = yield* Effect.map(UpdateRecord.read(dir), Option.getOrThrow);
            const lets = [candidate, previous].map((ticket) => BootGuard.refusal(record, ticket));
            assert.deepStrictEqual(
              lets.map((refusal) => refusal === undefined),
              [...may],
              tag,
            );
            const isHeld = yield* UpdateRecord.unsettled(dir);
            assert.isTrue(isHeld, "it takes no changes");
            const said = yield* stops(driver.start(ID, { ...initial, updateId: "u9" }), "store");
            assert.include(said, "is fine, and holds update u1 to 2, which alloco 2999.1.0 runs");
            assert.notInclude(said, "unreadable");
            const after = yield* file("json");
            assert.strictEqual(after, text);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("goes on after an update that is done, though its record names no copies", () =>
      Effect.gen(function* () {
        const { fs, dir, driver } = yield* setup();
        const text = yield* later(dir, "Done");
        const bare = yield* Effect.map(decodeJson(text), (record) =>
          Object.assign({}, record, { backup: null }),
        );
        yield* Effect.flatMap(encodeJson(bare), (json) =>
          fs.writeFileString(`${dir}/${ID}.json`, json),
        );
        const next = yield* begin(driver, ID, { ...initial, updateId: "u2" });
        assert.strictEqual(next._tag, "HandingOver");
      }).pipe(Effect.scoped),
    );

    it.effect.each(["Done", "RolledBack"])(
      "goes on after an update that a later release ended as %s",
      (tag) =>
        Effect.gen(function* () {
          const { dir, driver } = yield* setup();
          yield* later(dir, tag);
          const record = yield* Effect.map(UpdateRecord.read(dir), Option.getOrThrow);
          assert.isUndefined(BootGuard.refusal(record, previous));
          const isHeld = yield* UpdateRecord.unsettled(dir);
          assert.isFalse(isHeld, "it takes changes");
          const same = yield* begin(driver, ID, initial);
          assert.deepStrictEqual([same._tag, same.updateId], [tag, "u1"]);
          const next = yield* begin(driver, ID, { ...initial, updateId: "u2" });
          assert.deepStrictEqual([next._tag, next.updateId], ["HandingOver", "u2"]);
        }).pipe(Effect.scoped),
    );

    it.effect("reads the golden records of every format, and writes those of this one", () =>
      Effect.gen(function* () {
        const { fs, dir, storage } = yield* setup();
        const formats = Object.entries(Golden);
        assert.deepStrictEqual(
          formats.map(([format]) => Number(format)),
          Arr.range(1, Updater.version),
          "each format has its records in TestUpdaterFormats.json",
        );
        const cause = { _tag: "Started" } as const;
        for (const [format, records] of formats) {
          for (const golden of records) {
            const { release: _, ...machine } = golden.machine;
            assert.strictEqual(machine.state.format, Number(format));
            const text = yield* encodeJson(golden);
            yield* fs.writeFileString(`${dir}/${ID}.json`, text);
            const record = yield* Effect.map(UpdateRecord.read(dir), Option.getOrThrow);
            const found = yield* Effect.map(storage.read(), Option.getOrThrow);
            const state = yield* Machine.decode(Updater, found.state);
            assert.strictEqual(record.stage, stageOf(state));
            if (Number(format) !== Updater.version) continue;
            assert.strictEqual(state._tag, golden.machine.state._tag);
            const next = { ...machine, state: yield* Updater.encode(state) };
            const landed = yield* storage.apply({ id: ID, expected: machine.write, next, cause });
            assert.isTrue(landed);
            const written = yield* fs
              .readFileString(`${dir}/${ID}.json`)
              .pipe(Effect.flatMap(decodeJson));
            assert.deepStrictEqual(written, golden);
          }
          if (Number(format) !== Updater.version) continue;
          assert.sameMembers(
            records.map(({ machine }) => machine.state._tag),
            Object.keys(Updater.table.states),
          );
        }
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a record longer than it is read, before it replaces the one there", () =>
      Effect.gen(function* () {
        const { driver, walk, file } = yield* setup();
        yield* begin(driver, ID, initial);
        yield* walk(() => Effect.void);
        const before = yield* file("json");
        const long = { ...initial, updateId: "u2", settingsFile: "s".repeat(1024 * 1024) };
        const said = yield* stops(
          driver.start(ID, long, () => true),
          "store",
        );
        assert.include(said, "Nothing was written");
        const after = yield* file("json");
        assert.strictEqual(after, before);
        const state = yield* driver.read(ID);
        assert.strictEqual(state._tag, "Done");
      }).pipe(Effect.scoped),
    );

    it.effect("writes only over the exact record it expects, one writer at a time", () =>
      Effect.gen(function* () {
        const { storage, file } = yield* setup();
        const cause = { _tag: "Started" } as const;
        const state = yield* Updater.encode({ ...initial, _tag: "HandingOver" });
        const record = (revision: number, write: string): Driver.Stored => ({
          revision,
          write,
          holder: 1,
          owner: "someone",
          moves: revision,
          state,
        });
        const racing = ["a", "b", "c", "d"].map((write) =>
          storage.apply({ id: ID, expected: null, next: record(0, write), cause }),
        );
        // The lock is tried again after a real wait.
        const landed = yield* TestClock.withLive(Effect.all(racing, { concurrency: "unbounded" }));
        assert.strictEqual(landed.filter((won) => won).length, 1);
        const winner = yield* file("receipt");
        const stored = yield* file("json");
        assert.include(stored, `"write":"${winner}"`);

        const stale = { id: ID, expected: "not-it", next: record(1, "e"), cause };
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
