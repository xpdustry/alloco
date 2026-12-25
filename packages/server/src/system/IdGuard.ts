/**
 * After a restore, engine objects, directories and backups may still reference IDs newer
 * than the database. Advance the counter past any IDs we find for this installation before
 * issuing new ones. `restore-db` scans the folders it can access. Boot also checks the engine.
 */
import type { ShortIds } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";

import { IMAGE_REPOSITORY } from "#builds/BuildKit.ts";
import * as IdCounter from "#store/IdCounter.ts";
import * as ReadDb from "#store/ReadDb.ts";

/**
 * How long the engine's scan, and each folder's, may take before boot counts without it. An engine that
 * accepts and never answers, or a dead network mount, must not keep the panel away. They run side
 * by side: boot waits this long at most.
 */
const SCAN_DEADLINE = Duration.seconds(5);

/** What a scan read, and whether part of it could not be. */
interface Read {
  readonly names: ReadonlyArray<string>;
  readonly unreadable: ReadonlyArray<string>;
}

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const NOTHING: Read = { names: [], unreadable: [] };

/** Not there is nothing; there and unreadable is said. */
const unread = (path: string) => (error: PlatformError.PlatformError) =>
  Effect.succeed<Read>(isNotFound(error) ? NOTHING : { names: [], unreadable: [path] });

/** Names in `dir`: none if it is not there, unreadable if it is there and cannot be read. */
const namesOf = Effect.fn("IdGuard.namesOf")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readDirectory(dir).pipe(
    Effect.map((names): Read => ({ names, unreadable: [] })),
    Effect.catch(unread(dir)),
  );
});

/** Names below `root`, and a level deeper in its folders for `nested`. */
const namesIn = Effect.fn("IdGuard.namesIn")(function* (root: string, nested: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const top = yield* namesOf(root);
  if (!nested) return top;
  const below = yield* Effect.forEach(
    top.names,
    (entry) => {
      const child = path.join(root, entry);
      return fs.stat(child).pipe(
        Effect.flatMap((info) =>
          info.type === "Directory" ? namesOf(child) : Effect.succeed(NOTHING),
        ),
        Effect.catch(unread(child)),
      );
    },
    { concurrency: 8 },
  );
  const read: Read = {
    names: [...top.names, ...Arr.flatMap(below, (each) => each.names)],
    unreadable: [...top.unreadable, ...Arr.flatMap(below, (each) => each.unreadable)],
  };
  return read;
});

const unchecked = (reason: string, detail: string) =>
  Effect.as(
    Effect.logWarning("ids.rewind_unchecked").pipe(Effect.annotateLogs({ reason, detail })),
    { seen: [], unchecked: true } satisfies IdCounter.Sightings,
  );

export interface Folders {
  /**
   * `<vol>.<val>.<nonce>`, `.scratch/<bak|op>`, `.uploads/<upl>`, `.builds/scratch/<bld>`,
   * `.builds/cache/<prj>`.
   */
  readonly volumesDir: string;
  /** `<unt>`: a server's console output. */
  readonly consoleDir?: string | undefined;
  /** `<unt>/<mfl>`. */
  readonly managedDir?: string | undefined;
  /** `<vol>/<bak>.<nonce>.tar.zst`. */
  readonly backupsDir?: string | undefined;
}

/**
 * Counter values of the short IDs in folder names. A folder that is there and cannot be read, or
 * does not answer within `SCAN_DEADLINE`, leaves the guard unchecked, and says so; what the others
 * hold still counts.
 */
export const inFolders = Effect.fn("IdGuard.inFolders")(function* (
  folders: Folders,
  salt: ShortIds.Salt,
) {
  const path = yield* Path.Path;
  const read = (dir: string | undefined, nested: boolean) =>
    dir === undefined
      ? Effect.succeed(NOTHING)
      : namesIn(dir, nested).pipe(
          Effect.timeoutOption(SCAN_DEADLINE),
          Effect.map(
            Option.getOrElse((): Read => ({
              names: [],
              unreadable: [`${dir} (no answer within ${Duration.format(SCAN_DEADLINE)})`],
            })),
          ),
        );
  const listed = yield* Effect.all(
    [
      read(folders.volumesDir, false),
      read(path.join(folders.volumesDir, ".scratch"), false),
      read(path.join(folders.volumesDir, ".uploads"), false),
      read(path.join(folders.volumesDir, ".builds"), true),
      read(folders.consoleDir, false),
      read(folders.managedDir, true),
      read(folders.backupsDir, true),
    ],
    { concurrency: "unbounded" },
  );
  const names = Arr.flatMap(listed, (each) => each.names);
  const unreadable = Arr.flatMap(listed, (each) => each.unreadable);
  const seen = Arr.flatMap(names, (name) => IdCounter.countersIn(name, salt));
  if (unreadable.length === 0) return { seen, unchecked: false } satisfies IdCounter.Sightings;
  const missed = yield* unchecked(
    "Some folders could not be read, so the ID counter did not look in them",
    Arr.join(unreadable, ", "),
  );
  return { ...missed, seen } satisfies IdCounter.Sightings;
});

/** The ID labels alloco puts on networks and volumes; `*.name` labels hold what people typed. */
const ID_LABELS = [Label.organisation, Label.project, Label.volume];

const labelledIds = (labels: Readonly<Record<string, string>>) =>
  Arr.flatMap(ID_LABELS, (label) => {
    const value = labels[label];
    return value === undefined ? [] : [value];
  });

/**
 * How long after a boot that the engine alone did not answer the guard asks it again, and again, until
 * it does: then the mark in `ids.next` goes.
 */
const LOOK_AGAIN = Duration.seconds(30);

/**
 * A daemon that restarts may refuse for a moment: tried again until `SCAN_DEADLINE`, which comes
 * well before the tries run out.
 */
const ENGINE_RETRY = { schedule: Schedule.spaced(Duration.millis(500)), times: 20 };

/**
 * Counter values in the engine: containers, networks and volumes the engine lists as this
 * installation's, and build image tags, which carry no installation. None when it did not answer.
 */
const readEngine = Effect.fn("IdGuard.readEngine")(function* (
  engine: EngineShape,
  salt: ShortIds.Salt,
) {
  const listed = yield* Effect.all(
    [
      engine.listContainers(),
      engine.listNetworks(),
      engine.listVolumes(),
      engine.listImageTags(IMAGE_REPOSITORY),
    ],
    { concurrency: "unbounded" },
  ).pipe(Bounded.retry(ENGINE_RETRY), Effect.timeoutOption(SCAN_DEADLINE));
  if (Option.isNone(listed)) return Option.none();
  // The engine lists only this installation's objects. A container's labels hold its image's too,
  // which a tenant writes: only its name, which alloco gives it, counts. Networks and volumes have
  // no image.
  const [containers, networks, volumes, images] = listed.value;
  const texts = [
    ...Arr.map(containers, (container) => container.name),
    ...Arr.flatMap([...networks, ...volumes], (found) => [
      found.name,
      ...labelledIds(found.labels ?? {}),
    ]),
  ];
  return Option.some(
    Arr.flatMap([...texts, ...images], (text) => IdCounter.countersIn(text, salt)),
  );
});

/** What `readEngine` saw. An engine that did not answer leaves the guard unchecked, and says so. */
export const inEngine = Effect.fn("IdGuard.inEngine")(function* (
  engine: EngineShape,
  salt: ShortIds.Salt,
) {
  const seen = yield* readEngine(engine, salt);
  return Option.isSome(seen)
    ? ({ seen: seen.value, unchecked: false } satisfies IdCounter.Sightings)
    : yield* unchecked(
        "The engine could not be read, so the ID counter did not look at its objects",
        `no answer within ${Duration.format(SCAN_DEADLINE)}`,
      );
});

/**
 * The node's minter: settles the counter on what SQLite, `ids.next`, the engine and the folders say,
 * then puts it behind `Ids.make` until the node stops. Built before anything that mints. A boot
 * the engine alone did not answer asks it again in the background, so the mark does not outlive the
 * outage.
 */
export const layer = (options: Folders & { readonly dataDir: string }) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const engine = yield* Engine;
      const readDb = yield* ReadDb.ReadDb;
      const installation = yield* ReadDb.installationId;
      const salt = IdCounter.saltOf(installation);
      const [objects, folders] = yield* Effect.all(
        [inEngine(engine, salt), inFolders(options, salt)],
        { concurrency: "unbounded" },
      );
      const sightings: IdCounter.Sightings = {
        seen: [...objects.seen, ...folders.seen],
        unchecked: objects.unchecked || folders.unchecked,
      };
      const decision = yield* IdCounter.settle({
        dataDir: options.dataDir,
        inDatabase: readDb.read(IdCounter.highestInDatabase(salt)),
        sightings,
      });
      const counter = yield* IdCounter.reserving(options.dataDir, decision, salt);
      yield* IdCounter.mintWith(counter);
      // The engine only, and not while a folder is unread: each look into a dead network mount would
      // keep one of Node's four file threads for good. Such a mark stays until a boot reads all.
      if (!objects.unchecked || folders.unchecked) return;
      yield* Background.forkScoped(
        Effect.delay(readEngine(engine, salt), LOOK_AGAIN).pipe(
          Loops.repeat({ until: Option.isSome }),
          Effect.flatMap((again) => counter.seenWhole(Option.getOrElse(again, () => []))),
          Effect.flatMap(({ start }) =>
            start === undefined
              ? Effect.logInfo("ids.counter_checked")
              : Effect.logWarning("ids.counter_settled").pipe(
                  Effect.annotateLogs({ start, ahead: true, gap: true }),
                ),
          ),
          Effect.catch((error) =>
            Effect.logWarning("ids.counter_unchecked").pipe(
              Effect.annotateLogs({ error: String(error) }),
            ),
          ),
        ),
      );
    }),
  );
