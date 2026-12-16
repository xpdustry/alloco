/**
 * The node's ID counter: one for every prefix, reserved in blocks in `ids.next` beside the
 * database, never in it. `Ids.make` runs inside commit bodies and outside them: a reservation
 * written in the caller's transaction would roll back with it while its block stays in use, and
 * one committed on its own would nest commits. A file write needs neither lock, and `restore-db`
 * and an update's rollback replace `alloco.db` only, so neither takes the counter back.
 *
 * A value is handed out only once `ids.next` durably holds a bound past it. A crash or restart
 * abandons the rest of its block: gaps, never repeats.
 *
 * `ids.next` also says when the counter skipped the gap without having looked at Docker or every
 * folder (`4195328 unchecked`): further boots that cannot look either skip nothing more, so a node
 * looping with Docker down spends one gap, not one per boot. A boot or a check that saw it all
 * clears it.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 of the installation, synchronously, for the salt.
import * as NodeCrypto from "node:crypto";

import { FileMode, Ids } from "@alloco/contract";
import { ShortIds } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { SqlClient } from "effect/sql";

import * as Preflight from "./Preflight.ts";

const PRIVATE_FILE = FileMode.of({ owner: { r: true, w: true } });

/** Beside `alloco.db`: every counter value below the number it holds may have been handed out. */
export const FILE = "ids.next";

/** Values reserved per write of `ids.next`: what a crash or restart may skip. */
export const BLOCK = 1024;

/**
 * Skipped past everything seen after a rewind, a restore or a boot that could not look, for IDs
 * that left no trace the node can read: links, scripts, webhooks. At least this, plus a random part
 * below it (`gapOf`), so the same backup restored twice on an empty folder starts apart. 0.4 to
 * 0.8% of the 6-digit space.
 */
export const GAP = 2 ** 22;

export const gapOf = (): number => GAP + NodeCrypto.randomInt(GAP);

/**
 * How far past the known counter a sighting may lie and still count. A folder or an image tag names
 * no installation: another installation's ID in one inverts to any value, up to where minting
 * would stop. A rewind that hid more than this many IDs is not one this node lived through.
 */
export const WINDOW = 2 ** 24;

export const saltOf = (installation: string): ShortIds.Salt =>
  ShortIds.saltOf(NodeCrypto.createHash("sha256").update(installation).digest());

const SHORT_ID = new RegExp(
  `(?<![0-9a-z_])(?:${Arr.join(Ids.prefixes, "|")})_([0-9a-hjkmnp-tv-z]{6,11})(?![0-9a-z])`,
  "gu",
);

/** The counter value of every short entity ID in `text`, as the installation of `salt` mints. */
export const countersIn = (text: string, salt: ShortIds.Salt): ReadonlyArray<number> =>
  Arr.flatMap(Array.from(text.matchAll(SHORT_ID)), (match) => {
    const counter = ShortIds.counterOf(match[1] ?? "", salt);
    return counter === undefined ? [] : [counter];
  });

/** What `ids.next` held. */
export type Reserved = number | "missing" | "unreadable";

/** `ids.next`: the bound, and whether the gap was skipped since the node was last seen whole. */
export interface Stored {
  readonly reserved: Reserved;
  readonly unchecked: boolean;
}

const RESERVED = /^(?<value>\d{1,16})(?<mark> unchecked)?\n?$/u;

/** Anything but a bound, with or without the mark, is unreadable: a rewind, so the gap. */
export const readReserved = Effect.fn("IdCounter.readReserved")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true)))) {
    return { reserved: "missing", unchecked: false } satisfies Stored;
  }
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const groups = RESERVED.exec(text)?.groups;
  const value = Number(groups?.["value"] ?? Number.NaN);
  const stored: Stored = Number.isSafeInteger(value)
    ? { reserved: value, unchecked: groups?.["mark"] !== undefined }
    : { reserved: "unreadable", unchecked: false };
  return stored;
});

/** Temp file, fsync, rename, fsync the directory: the bound is on disk before a value under it is used. */
const writeReserved = Effect.fn("IdCounter.writeReserved")(function* (
  file: string,
  value: number,
  unchecked: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temporary = `${file}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(temporary, { flag: "wx", mode: PRIVATE_FILE });
      yield* handle.writeAll(
        new TextEncoder().encode(`${value}${unchecked ? " unchecked" : ""}\n`),
      );
      yield* handle.sync;
    }),
  ).pipe(
    Effect.andThen(fs.rename(temporary, file)),
    Effect.andThen(Preflight.syncDirectory(path.dirname(file))),
    Effect.tapError(() => Effect.ignore(fs.remove(temporary, { force: true }))),
  );
});

const PREFIXES: ReadonlySet<string> = new Set(Ids.prefixes);

/** Every table with an `id` column: those `highestInDatabase` reads. */
export const tablesWithId = Effect.fn("IdCounter.tablesWithId")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe(`
    SELECT m.name FROM sqlite_schema m, pragma_table_info(m.name) c
    WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND c.name = 'id'
  `).values;
  return Arr.flatMap(rows, ([table]) => (typeof table === "string" ? [table] : []));
});

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * One past the highest counter value of any row's own `id`: what the database committed. Read at
 * every boot, so an `ids.next` older than the database never hands its IDs out again. Only `id`
 * columns, which alloco alone writes, so no window: a `*_id` column may hold what a person typed.
 */
export const highestInDatabase = Effect.fn("IdCounter.highestInDatabase")(function* (
  salt: ShortIds.Salt,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* tablesWithId();
  let next = 0;
  for (const table of tables) {
    // The primary key's own index: no sort, no regex, a prefix check and the inverse per row.
    const rows = yield* sql.unsafe(`SELECT id FROM ${quoted(table)}`).values;
    for (const [id] of rows) {
      if (typeof id !== "string") continue;
      const cut = id.indexOf("_");
      if (cut < 0 || !PREFIXES.has(id.slice(0, cut))) continue;
      const counter = ShortIds.counterOf(id.slice(cut + 1), salt);
      if (counter !== undefined && counter >= next) next = counter + 1;
    }
  }
  return next;
});

/** What the node sees of its IDs outside SQLite, as counter values. */
export interface Sightings {
  /**
   * From Docker objects carrying this installation's label, folder names and build tags. A folder
   * or a tag names no installation, so any of these may be another's: `WINDOW` bounds them all.
   */
  readonly seen: ReadonlyArray<number>;
  /** Docker or a folder could not be read, or was not looked at: a whole-root rollback could go unseen. */
  readonly unchecked: boolean;
}

export const NOTHING_SEEN: Sightings = { seen: [], unchecked: false };

/** What a process that reads neither Docker nor the folders saw: the gap, once, and the mark. */
export const NOT_LOOKED: Sightings = { seen: [], unchecked: true };

export interface Decision {
  readonly start: number;
  /** `ids.next` was unreadable, or the database holds an ID it does not cover. */
  readonly rewound: boolean;
  /** Something outside SQLite was seen at or past the known counter. */
  readonly ahead: boolean;
  readonly gap: boolean;
  /** Sightings ignored as too far ahead to be ours. */
  readonly ignored: number;
  /** The mark it leaves in `ids.next`: the gap was skipped since the node was last seen whole. */
  readonly unchecked: boolean;
}

const nextAfter = (values: ReadonlyArray<number>) =>
  values.reduce((next, value) => Math.max(next, value + 1), 0);

/** Where the counter starts: past every bound it knows of, and past every ID of its own it sees. */
export const decide = (input: {
  readonly stored: Stored;
  /** `highestInDatabase`. */
  readonly inDatabase: number;
  readonly sightings: Sightings;
  readonly restore: boolean;
  /** How far to skip, `gapOf()`. */
  readonly gapSize: number;
}): Decision => {
  const reserved = typeof input.stored.reserved === "number" ? input.stored.reserved : 0;
  // A database ahead of ids.next, or ids.next gone while the database holds short IDs: the file
  // went back, and whatever went out since without a row went with it.
  const rewound = input.stored.reserved === "unreadable" || input.inDatabase > reserved;
  const known = Math.max(reserved, input.inDatabase);
  const counted = Arr.filter(input.sightings.seen, (value) => value < known + WINDOW);
  const seen = nextAfter(counted);
  const ahead = seen > known;
  // Unseen, a whole-root rollback looks like a restart: the gap, once until the node is seen whole.
  const blind = input.sightings.unchecked && !input.stored.unchecked;
  const gap = rewound || ahead || input.restore || blind;
  return {
    start: Math.max(known, seen) + (gap ? input.gapSize : 0),
    rewound,
    ahead,
    gap,
    ignored: input.sightings.seen.length - counted.length,
    unchecked: input.sightings.unchecked,
  };
};

/** Moves the counter past everything it knows and sees, and writes where it starts to `ids.next`. */
export const settle = Effect.fn("IdCounter.settle")(function* <E>(options: {
  readonly dataDir: string;
  /** `highestInDatabase` of the database it counts for. */
  readonly inDatabase: Effect.Effect<number, E>;
  readonly sightings: Sightings;
  readonly restore?: boolean | undefined;
}) {
  const path = yield* Path.Path;
  const file = path.join(options.dataDir, FILE);
  const stored = yield* readReserved(file);
  const inDatabase = yield* options.inDatabase;
  const decision = decide({
    stored,
    inDatabase,
    sightings: options.sightings,
    restore: options.restore === true,
    gapSize: gapOf(),
  });
  yield* writeReserved(file, decision.start, decision.unchecked);
  if (decision.rewound || decision.ahead || decision.ignored > 0 || options.sightings.unchecked) {
    yield* Effect.logWarning("ids.counter_settled").pipe(
      Effect.annotateLogs({
        file,
        reserved: String(stored.reserved),
        marked: stored.unchecked,
        inDatabase,
        start: decision.start,
        rewound: decision.rewound,
        ahead: decision.ahead,
        gap: decision.gap,
        ignored: decision.ignored,
        unchecked: options.sightings.unchecked,
      }),
    );
  }
  return decision;
});

/**
 * Hands out values from `start` on, reserving `BLOCK` at a time in `ids.next` before any value of
 * the block is used. A reservation holds only its own semaphore, never the commit lock, so a
 * commit body may mint. A failed write dies: no value is handed out that `ids.next` does not cover.
 * Each reservation keeps the mark `settle` left, until `seenWhole` clears it.
 */
export const reserving = Effect.fn("IdCounter.reserving")(function* (
  dataDir: string,
  decision: Pick<Decision, "start" | "unchecked">,
  salt: ShortIds.Salt,
) {
  const { start } = decision;
  let unchecked = decision.unchecked;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dataDir, FILE);
  const lock = yield* Semaphore.make(1);
  let next = start;
  let end = start;
  const reserve = lock
    .withPermits(1)(
      Effect.suspend(() =>
        next < end
          ? Effect.void
          : writeReserved(file, end + BLOCK, unchecked).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  end += BLOCK;
                }),
              ),
            ),
      ),
    )
    .pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.uninterruptible,
      Effect.mapError((cause) => new Error(`could not reserve IDs in ${file}`, { cause })),
      Effect.orDie,
    );
  const take: Effect.Effect<number> = Effect.suspend(() =>
    next < end ? Effect.succeed(next++) : Effect.andThen(reserve, take),
  );
  /**
   * After a later look that read Docker and every folder, what a boot that saw it all would do: past
   * any ID of its own not yet handed out, which a rewind hid, plus the gap, and the mark cleared, so
   * a snapshot of the root taken from now on gets the gap if it comes back unseen.
   */
  const seenWhole = (seen: ReadonlyArray<number>) =>
    lock
      .withPermits(1)(
        Effect.suspend(() => {
          const past = nextAfter(
            Arr.filter(seen, (value) => value >= next && value < next + WINDOW),
          );
          const moved = past > next;
          const to = moved ? past + gapOf() : end;
          return writeReserved(file, to, false).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                unchecked = false;
                if (!moved) return;
                next = to;
                end = to;
              }),
            ),
            Effect.as({ start: moved ? to : undefined }),
          );
        }),
      )
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.uninterruptible,
      );
  return { next: take, salt, seenWhole } satisfies Ids.Counter & {
    readonly seenWhole: typeof seenWhole;
  };
});

/** Mints with `counter` for the scope, then puts back what minted before. */
export const mintWith = (counter: Ids.Counter) => Ids.minting(Ids.counted(counter));
