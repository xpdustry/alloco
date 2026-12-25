/**
 * The node's ID counter on a real SQLite file: no value handed out twice through concurrent mints,
 * reservations inside commit bodies, rolled back bodies, restarts and a lost `ids.next`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { Ids, ShortIds } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import { CommitCoordinator } from "./Commit.ts";
import * as IdCounter from "./IdCounter.ts";
import { ReadDb } from "./ReadDb.ts";
import { ReadSql } from "./ReadSql.ts";
import * as TestStore from "./TestStore.ts";

const PACKAGE = NodeURL.fileURLToPath(new URL("../../", import.meta.url));

const INSTALLATION = "ins_01m9xmrxykek4smfwnvtyfd85d";
const SALT = IdCounter.saltOf(INSTALLATION);

const nothing = IdCounter.NOTHING_SEEN;

const counterOf = (id: string) => ShortIds.counterOf(id.slice(id.indexOf("_") + 1), SALT) ?? -1;

/** Settles the counter on this store and `ids.next`, as boot does, and mints with it for the scope. */
const open = Effect.fn("open")(function* (
  directory: string,
  sightings: IdCounter.Sightings = nothing,
) {
  const readDb = yield* ReadDb;
  const decision = yield* IdCounter.settle({
    dataDir: directory,
    inDatabase: readDb.read(IdCounter.highestInDatabase(SALT)),
    sightings,
  });
  const counter = yield* IdCounter.reserving(directory, decision, SALT);
  yield* IdCounter.mintWith(counter);
  return decision;
});

const reservedIn = (directory: string) =>
  Effect.map(IdCounter.readReserved(`${directory}/${IdCounter.FILE}`), (stored) => stored.reserved);

/** `start` skipped the gap past `from`: at least `GAP`, under twice that. */
const assertGapped = (start: number, from: number) => {
  assert.isAtLeast(start, from + IdCounter.GAP);
  assert.isBelow(start, from + 2 * IdCounter.GAP);
};

// Not concurrent: each row puts its own counter behind the process-wide `Ids.make`.
layer(TestStore.platform, { buildPerTest: true })("ID counter", (it) => {
  it("starts past every bound it knows and every ID of its own it sees", () => {
    const decide = (
      input: Partial<Parameters<typeof IdCounter.decide>[0]> & {
        readonly reserved?: IdCounter.Reserved;
        readonly marked?: boolean;
      },
    ) => {
      const { reserved = "missing", marked = false, ...rest } = input;
      return IdCounter.decide({
        stored: { reserved, unchecked: marked },
        inDatabase: 0,
        sightings: nothing,
        restore: false,
        gapSize: IdCounter.GAP,
        ...rest,
      });
    };
    const seen = (...values: ReadonlyArray<number>) => ({ ...nothing, seen: values });
    // A new installation, or one upgraded from long IDs.
    assert.deepInclude(decide({}), { start: 0, gap: false });
    // A restart: where ids.next got to, the database behind it.
    assert.deepInclude(decide({ reserved: 5000, inDatabase: 4000 }), { start: 5000, gap: false });
    // ids.next gone while the database holds short IDs, or behind it: a rewind, plus the gap.
    assert.deepInclude(decide({ inDatabase: 1500 }), {
      start: 1500 + IdCounter.GAP,
      rewound: true,
    });
    assert.deepInclude(decide({ reserved: 900, inDatabase: 1000 }), {
      start: 1000 + IdCounter.GAP,
      rewound: true,
    });
    assert.deepInclude(decide({ reserved: "unreadable" }), {
      start: IdCounter.GAP,
      rewound: true,
    });
    // The database counts whatever its IDs say: only alloco writes them.
    assert.deepInclude(decide({ reserved: 5000, inDatabase: 2 ** 40 }), {
      start: 2 ** 40 + IdCounter.GAP,
    });
    // A restore always skips the gap.
    assert.deepInclude(decide({ reserved: 5000, restore: true }), {
      start: 5000 + IdCounter.GAP,
    });
    // The engine ahead of ids.next: the root was rolled back.
    assert.deepInclude(decide({ reserved: 5000, sightings: seen(7000, 12) }), {
      start: 7001 + IdCounter.GAP,
      ahead: true,
    });
    // Behind it: a restart, nothing more.
    assert.deepInclude(decide({ reserved: 5000, sightings: seen(4999) }), {
      start: 5000,
      gap: false,
    });
    // A folder or a tag can be another installation's: one beyond the window is not ours.
    assert.deepInclude(decide({ reserved: 5000, sightings: seen(5000 + IdCounter.WINDOW, 6000) }), {
      start: 6001 + IdCounter.GAP,
      ignored: 1,
    });
    // The window starts from the database too.
    assert.deepInclude(
      decide({ reserved: 5000, inDatabase: 9000, sightings: seen(9000 + IdCounter.WINDOW - 1) }),
      { start: 9000 + IdCounter.WINDOW + IdCounter.GAP },
    );
    // Unread, a whole-root rollback looks like a restart: the gap, and the mark in ids.next.
    const blind = { ...nothing, unchecked: true };
    assert.deepInclude(decide({ reserved: 5000, sightings: blind }), {
      start: 5000 + IdCounter.GAP,
      gap: true,
      unchecked: true,
    });
    // Once: further boots that cannot look skip nothing more, so a crash loop costs one gap.
    assert.deepInclude(decide({ reserved: 5000, marked: true, sightings: blind }), {
      start: 5000,
      gap: false,
      unchecked: true,
    });
    // A mark on a bound the database is past is still a rewind.
    assert.deepInclude(
      decide({ reserved: 5000, marked: true, inDatabase: 6000, sightings: blind }),
      {
        start: 6000 + IdCounter.GAP,
        unchecked: true,
      },
    );
    // A boot that sees it all clears the mark.
    assert.deepInclude(decide({ reserved: 5000, marked: true }), {
      start: 5000,
      gap: false,
      unchecked: false,
    });
    // The gap's size is the caller's: random, so the same backup restored twice starts apart.
    assert.deepInclude(decide({ inDatabase: 1000, restore: true, gapSize: IdCounter.GAP + 7 }), {
      start: 1000 + IdCounter.GAP + 7,
    });
  });

  it.effect("reads ids.next with its mark, and anything else as a rewind", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const file = `${directory}/${IdCounter.FILE}`;
      const read = (text: string) =>
        Effect.andThen(fs.writeFileString(file, text), IdCounter.readReserved(file));
      // As this release writes it, and as the round before the mark did.
      const marked = yield* read("4195328 unchecked\n");
      assert.deepStrictEqual(marked, { reserved: 4195328, unchecked: true });
      const older = yield* read("5000\n");
      assert.deepStrictEqual(older, { reserved: 5000, unchecked: false });
      for (const text of ["5000 uncheck\n", "5000 checked\n", "unchecked\n", "5000  unchecked\n"]) {
        const stored = yield* read(text);
        assert.deepStrictEqual(stored, { reserved: "unreadable", unchecked: false }, text);
      }
      // Every gap is random, in [GAP, 2 GAP).
      const gaps = Arr.map(Arr.range(1, 64), () => IdCounter.gapOf());
      for (const gap of gaps) assertGapped(gap, 0);
      assert.isAbove(new Set(gaps).size, 60);
    }),
  );

  it.effect(
    "a boot that cannot look skips the gap once, until a reservation or a crash, and a full one clears it",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const fs = yield* FileSystem.FileSystem;
        const store = TestStore.database(directory);
        const file = `${directory}/${IdCounter.FILE}`;
        const blind = IdCounter.NOT_LOOKED;
        yield* TestStore.boot(store)(Effect.scoped(open(directory)));
        // Cannot look: the gap, marked before a single value goes out.
        const first = yield* TestStore.boot(store)(Effect.scoped(open(directory, blind)));
        assertGapped(first.start, 0);
        const marked = yield* fs.readFileString(file);
        assert.strictEqual(marked, `${first.start} unchecked\n`);
        // Killed before it minted, then a second boot that cannot look: no second gap.
        const second = yield* TestStore.boot(store)(
          Effect.scoped(
            Effect.gen(function* () {
              const decision = yield* open(directory, blind);
              // A reservation keeps the mark.
              yield* Ids.make("prj");
              return decision;
            }),
          ),
        );
        assert.strictEqual(second.start, first.start);
        const kept = yield* fs.readFileString(file);
        assert.strictEqual(kept, `${first.start + IdCounter.BLOCK} unchecked\n`);
        // A boot that sees it all clears it, and the next blind one pays again.
        yield* TestStore.boot(store)(Effect.scoped(open(directory)));
        const cleared = yield* fs.readFileString(file);
        assert.strictEqual(cleared, `${first.start + IdCounter.BLOCK}\n`);
        const third = yield* TestStore.boot(store)(Effect.scoped(open(directory, blind)));
        assertGapped(third.start, first.start + IdCounter.BLOCK);
      }),
  );

  it.effect("reads the table of every prefix the counter mints", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const scanned = yield* TestStore.boot(TestStore.database(directory))(
        Effect.gen(function* () {
          const readDb = yield* ReadDb;
          return yield* readDb.read(
            Effect.gen(function* () {
              const sql = yield* ReadSql;
              const tables = yield* IdCounter.tablesWithId();
              const schemas = yield* Effect.forEach(
                tables,
                (table) =>
                  sql<{
                    readonly sql: string;
                  }>`SELECT sql FROM sqlite_schema WHERE name = ${table}`,
                { concurrency: 1 },
              );
              // Each table checks its own `id` against its prefix: `id TEXT ... CHECK (id GLOB 'org_*')`.
              return Arr.flatMap(Arr.flatten(schemas), (row) =>
                Arr.map(
                  Array.from(row.sql.matchAll(/\(id GLOB '([a-z]+)_\*'/gu)),
                  (match) => match[1],
                ),
              );
            }),
          );
        }),
      );
      // Installations and system backups take random IDs, never the counter's.
      const minted = Arr.filter(Ids.prefixes, (prefix) => prefix !== "ins" && prefix !== "sbk");
      assert.includeMembers(scanned, minted);
    }),
  );

  it("finds short IDs of every prefix in names, and nothing else", () => {
    const unit = `unt_${ShortIds.suffixOf(10, SALT)}`;
    const volume = `vol_${ShortIds.suffixOf(11, SALT)}`;
    const grown = `bak_${ShortIds.suffixOf(2 ** 30 + 5, SALT)}`;
    assert.deepStrictEqual(
      IdCounter.countersIn(`alloco.ins_01m9xmrxykek4smfwnvtyfd85d.${unit}`, SALT),
      [10],
    );
    assert.deepStrictEqual(
      IdCounter.countersIn(`${volume}.val_01h455vb4pex5vsknk084sn02q.k7m4t9zz`, SALT),
      [11],
    );
    assert.deepStrictEqual(IdCounter.countersIn(`${grown}.k7m4t9zz.tar.zst`, SALT), [2 ** 30 + 5]);
    for (const text of ["unt_01h455vb4pex5vsknk084sn02q", "xyz_k7m4t9", "unt_k7m4t", "gateway"]) {
      assert.deepStrictEqual(IdCounter.countersIn(text, SALT), [], text);
    }
  });

  it.effect(
    "never hands a value out twice: concurrent mints, blocks crossed in commit bodies, rollbacks, restarts",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const minted: Array<string> = [];
        const store = TestStore.database(directory);
        // First run: 40 fibers, some minting inside commits, a third of those rolled back.
        yield* TestStore.boot(store)(
          Effect.scoped(
            Effect.gen(function* () {
              yield* open(directory);
              const commits = yield* CommitCoordinator;
              yield* Effect.forEach(
                Arr.range(1, 40),
                (fiber) =>
                  Effect.forEach(
                    Arr.range(1, 60),
                    (step) =>
                      step % 3 === 0
                        ? commits
                            .commit(
                              Effect.gen(function* () {
                                const id = yield* Ids.make("org");
                                const more = yield* Effect.forEach(
                                  Arr.range(1, 6),
                                  () => Ids.make("org"),
                                  { concurrency: 1 },
                                );
                                minted.push(id, ...more);
                                yield* TestStore.insertOrganisation(id, `${fiber}-${step}`);
                                if (step % 9 === 0) return yield* Effect.fail("rolled back");
                                return { result: undefined };
                              }),
                            )
                            .pipe(Effect.exit)
                        : Effect.map(Ids.make("unt"), (id) => {
                            minted.push(id);
                          }),
                    { concurrency: 1, discard: true },
                  ),
                { concurrency: "unbounded", discard: true },
              );
            }),
          ),
        );
        assert.isAbove(minted.length, 3 * IdCounter.BLOCK);
        const firstRun = Math.max(...Arr.map(minted, counterOf));
        const reserved = yield* reservedIn(directory);
        assert.isTrue(typeof reserved === "number" && reserved > firstRun, String(reserved));
        // A restart, and a body that crosses a block boundary on its own.
        yield* TestStore.boot(store)(
          Effect.scoped(
            Effect.gen(function* () {
              const decision = yield* open(directory);
              assert.isFalse(decision.gap);
              const commits = yield* CommitCoordinator;
              const inBody = yield* commits.commit(
                Effect.map(
                  Effect.forEach(Arr.range(1, IdCounter.BLOCK + 10), () => Ids.make("aud"), {
                    concurrency: 1,
                  }),
                  (result) => ({ result }),
                ),
              );
              minted.push(...inBody);
            }),
          ),
        );
        // One counter for every prefix: no suffix twice, whatever prefix it went out under.
        const suffixes = Arr.map(minted, (id) => id.slice(id.indexOf("_") + 1));
        assert.lengthOf(new Set(suffixes), suffixes.length);
      }),
  );

  it.effect("counts from the database when ids.next is lost, plus the gap", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const fs = yield* FileSystem.FileSystem;
      const store = TestStore.database(directory);
      const kept = yield* TestStore.boot(store)(
        Effect.scoped(
          Effect.gen(function* () {
            yield* open(directory);
            const ids = yield* Effect.forEach(
              Arr.range(1, 2 * IdCounter.BLOCK),
              () => Ids.make("org"),
              { concurrency: 1 },
            );
            const last = ids.at(-1) ?? "";
            yield* TestStore.write(TestStore.insertOrganisation(last, "kept"));
            return last;
          }),
        ),
      );
      yield* fs.remove(`${directory}/${IdCounter.FILE}`);
      const decision = yield* TestStore.boot(store)(Effect.scoped(open(directory)));
      assert.isTrue(decision.rewound);
      assertGapped(decision.start, counterOf(kept) + 1);
    }),
  );

  it.effect("never mints again what the database holds when an older ids.next comes back", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const fs = yield* FileSystem.FileSystem;
      const store = TestStore.database(directory);
      // ids.next as the first boot left it, before a single ID went out.
      yield* TestStore.boot(store)(Effect.scoped(open(directory)));
      const older = yield* fs.readFile(`${directory}/${IdCounter.FILE}`);
      const kept = yield* TestStore.boot(store)(
        Effect.scoped(
          Effect.gen(function* () {
            yield* open(directory);
            const ids = yield* Effect.forEach(Arr.range(1, 50), () => Ids.make("org"), {
              concurrency: 1,
            });
            yield* Effect.forEach(
              ids,
              (id) => TestStore.write(TestStore.insertOrganisation(id, id)),
              {
                concurrency: 1,
                discard: true,
              },
            );
            return ids;
          }),
        ),
      );
      yield* fs.writeFile(`${directory}/${IdCounter.FILE}`, older);
      const again = yield* TestStore.boot(store)(
        Effect.scoped(
          Effect.gen(function* () {
            const decision = yield* open(directory);
            const ids = yield* Effect.forEach(Arr.range(1, 50), () => Ids.make("org"), {
              concurrency: 1,
            });
            yield* Effect.forEach(
              ids,
              (id) => TestStore.write(TestStore.insertOrganisation(id, id)),
              {
                concurrency: 1,
                discard: true,
              },
            );
            return decision;
          }),
        ),
      );
      assert.isTrue(again.rewound);
      assertGapped(again.start, Math.max(...Arr.map(kept, counterOf)) + 1);
    }),
  );

  it.effect("a later look that sees it all clears the mark, and moves past what a rewind hid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* TestStore.dataDir;
      const file = `${directory}/${IdCounter.FILE}`;
      const counter = yield* IdCounter.reserving(directory, { start: 100, unchecked: true }, SALT);
      const first = yield* counter.next;
      assert.strictEqual(first, 100);
      const marked = yield* fs.readFileString(file);
      assert.strictEqual(marked, `${100 + IdCounter.BLOCK} unchecked\n`);
      // Behind what went out, or beyond the window: nothing to move past.
      const checked = yield* counter.seenWhole([50, 100, 101 + IdCounter.WINDOW]);
      assert.isUndefined(checked.start);
      const cleared = yield* fs.readFileString(file);
      assert.strictEqual(cleared, `${100 + IdCounter.BLOCK}\n`);
      const second = yield* counter.next;
      assert.strictEqual(second, 101);
      // Ahead of what went out: past it, plus the gap, and on from there.
      const moved = yield* counter.seenWhole([105]);
      assertGapped(moved.start ?? 0, 106);
      const after = yield* counter.next;
      assert.strictEqual(after, moved.start);
      const reserved = yield* reservedIn(directory);
      assert.strictEqual(reserved, after + IdCounter.BLOCK);
    }),
  );

  it.effect("dies loudly in a process that mints before any counter is in place", () =>
    Effect.gen(function* () {
      const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
      const ran = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { Ids } from "@alloco/contract";
           import * as Effect from "effect/Effect";
           const exit = await Effect.runPromiseExit(Ids.make("unt"));
           console.log(exit._tag, String(exit.cause));`,
        ],
        { cwd: PACKAGE, env: { PATH: path }, encoding: "utf8" },
      );
      assert.match(
        ran.stdout,
        /^Failure .*Cannot mint an entity ID before an ID counter is configured/u,
        ran.stderr,
      );
    }),
  );

  it.effect("dies, handing nothing out, when it cannot reserve", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const counter = yield* IdCounter.reserving(
        `${directory}/gone`,
        { start: 0, unchecked: false },
        SALT,
      );
      const exit = yield* Effect.exit(counter.next);
      assert.isTrue(Exit.hasDies(exit));
    }),
  );
});
