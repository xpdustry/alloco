/**
 * The rewind guard: what it reads of this installation's IDs in the engine and in folders, and the
 * rewinds it covers, on a real SQLite file and a fake engine.
 */
import { Ids, Ownership, ShortIds } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as TestClock from "effect/testing/TestClock";

import * as IdCounter from "#store/IdCounter.ts";
import * as ReadDb from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import * as IdGuard from "./IdGuard.ts";

const OTHER = "ins_01h455vb4pex5vsknk084sn02q";

/** A node root: `data` with a migrated store, and the folders beside it. */
const root = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* TestStore.dataDir;
  for (const name of ["data", "volumes", "managed", "backups"]) {
    yield* fs.makeDirectory(`${dir}/${name}`, { recursive: true, mode: 0o700 });
  }
  return {
    dataDir: `${dir}/data`,
    volumesDir: `${dir}/volumes`,
    managedDir: `${dir}/managed`,
    backupsDir: `${dir}/backups`,
    consoleDir: `${dir}/data/console`,
  };
});

type Root = Effect.Success<typeof root>;

/**
 * Boots the store and the guard, as the node does, with what `objects` leaves in the engine first,
 * and runs `use` with the guard's minter in place.
 */
const boot = <A, E, R>(
  at: Root,
  folders: Partial<IdGuard.Folders>,
  use: (installation: string, engine: Engine["Service"]) => Effect.Effect<A, E, R>,
  objects: (
    engine: Engine["Service"],
    installation: string,
  ) => Effect.Effect<unknown, EngineFailure> = () => Effect.void,
  /** The engine accepts and never answers while `silent`, as while it starts its containers after a restart. */
  quiet: { silent: boolean } = { silent: false },
) =>
  TestStore.boot(TestStore.database(at.dataDir))(
    Effect.gen(function* () {
      const installation = yield* ReadDb.installationId;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* Layer.build(FakeEngine.layer({ installation }));
          const engineService = Context.get(engine, Engine);
          yield* Effect.orDie(objects(engineService, installation));
          const seen = Context.add(engine, Engine, {
            ...engineService,
            listContainers: (labels) =>
              quiet.silent ? Effect.never : engineService.listContainers(labels),
          });
          const guard = IdGuard.layer({
            dataDir: at.dataDir,
            volumesDir: at.volumesDir,
            ...folders,
          });
          yield* Layer.build(guard.pipe(Layer.provide(Layer.succeedContext(seen))));
          return yield* use(installation, engineService);
        }),
      );
    }),
  );

/** Runs `booting` while the test clock moves a second every few real milliseconds. */
const clocked = <A, E, R>(booting: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(
    booting,
    Effect.forever(
      Effect.sleep(Duration.millis(10)).pipe(
        TestClock.withLive,
        Effect.andThen(TestClock.adjust(Duration.seconds(1))),
      ),
    ),
  );

const counterOf = (installation: string, id: string) =>
  ShortIds.counterOf(id.slice(id.indexOf("_") + 1), IdCounter.saltOf(installation)) ?? -1;

const all = (at: Root): Partial<IdGuard.Folders> => ({
  managedDir: at.managedDir,
  backupsDir: at.backupsDir,
  consoleDir: at.consoleDir,
});

/**
 * Removes `ids.next` while the database does not contain any issued ID, as after restoring a backup
 * from before short IDs. Only the folders and the engine still show how far the counter went.
 */
const rewind = Effect.fn("rewind")(function* (at: Root) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(`${at.dataDir}/${IdCounter.FILE}`);
});

// Not concurrent: each row puts its own counter behind the process-wide `Ids.make`.
layer(TestStore.platform, { buildPerTest: true })("rewind guard", (it) => {
  it.effect("reads IDs in every folder the node names after one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = yield* root;
      const salt = IdCounter.saltOf(OTHER);
      const id = (prefix: string, counter: number) =>
        `${prefix}_${ShortIds.suffixOf(counter, salt)}`;
      const dirs = [
        `${at.volumesDir}/${id("vol", 1)}.${id("val", 2)}.k7m4t9zz`,
        `${at.volumesDir}/.scratch/${id("bak", 3)}`,
        `${at.volumesDir}/.scratch/${id("op", 4)}`,
        `${at.volumesDir}/.uploads/${id("upl", 5)}`,
        `${at.volumesDir}/.builds/scratch/${id("bld", 6)}`,
        `${at.volumesDir}/.builds/cache/${id("prj", 7)}`,
        `${at.managedDir}/${id("unt", 8)}`,
        `${at.backupsDir}/${id("vol", 10)}`,
        `${at.consoleDir}/${id("unt", 12)}`,
        // Long IDs and the system backups' own folder say nothing of the counter.
        `${at.volumesDir}/vol_01h455vb4pex5vsknk084sn02q.val_01h455vb4pex5vsknk084sn02r.k7m4t9zz`,
        `${at.backupsDir}/system`,
      ];
      for (const dir of dirs) yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(`${at.managedDir}/${id("unt", 8)}/${id("mfl", 9)}`, "secret");
      yield* fs.writeFileString(
        `${at.backupsDir}/${id("vol", 10)}/${id("bak", 11)}.k7m4t9zz.tar.zst`,
        "",
      );
      const read = yield* IdGuard.inFolders({ ...at }, salt);
      assert.deepStrictEqual(
        [...read.seen].sort((a, b) => a - b),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      );
      assert.isFalse(read.unchecked);
    }),
  );

  it.effect("reads this installation's engine objects by what alloco wrote, and build tags", () =>
    Effect.gen(function* () {
      const installation = "ins_01m9xmrxykek4smfwnvtyfd85d";
      const salt = IdCounter.saltOf(installation);
      const id = (prefix: string, counter: number) =>
        `${prefix}_${ShortIds.suffixOf(counter, salt)}`;
      const seen = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(FakeEngine.layer({ installation }));
          const engine = yield* Effect.provideContext(Engine, context);
          const control = yield* Effect.provideContext(FakeEngine.FakeEngineControl, context);
          yield* engine.createVolume({
            name: `alloco.${installation}.${id("vol", 40)}`,
            kind: "volume",
            labels: { [Label.installation]: installation, [Label.project]: id("prj", 41) },
          });
          yield* engine.createNetwork({
            name: `alloco.${installation}.${id("prj", 42)}`,
            kind: "project-network",
            subnet: "10.42.7.0/24",
            labels: { [Label.installation]: installation },
          });
          // A server's labels hold its image's, which its tenant wrote: only its name counts.
          yield* control.addImage("nginx:1.27");
          yield* engine.createContainer({
            name: `alloco.${installation}.${id("unt", 44)}`,
            kind: "server",
            labels: {
              [Label.installation]: installation,
              [Label.unit]: id("unt", 44),
              [Label.operation]: id("op", 500),
            },
            image: "nginx:1.27",
            user: { uid: Ownership.containerUid(101), gid: Ownership.containerGid(101) },
            resources: { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024 },
            network: { mode: "none" },
          });
          // What a person typed is no ID, whatever it looks like.
          yield* engine.createVolume({
            name: `alloco.${installation}.gateway-data`,
            kind: "gateway-volume",
            labels: { [Label.installation]: installation, [Label.unitName]: id("unt", 600) },
          });
          yield* control.addImage(`alloco.local/build:${id("bld", 43)}`);
          return yield* IdGuard.inEngine(engine, salt);
        }),
      );
      assert.deepStrictEqual(
        [...seen.seen].sort((a, b) => a - b),
        [40, 41, 42, 43, 44],
      );
      assert.isFalse(seen.unchecked);
    }),
  );

  it.effect("counts without the engine when it cannot be read, and says so", () =>
    Effect.gen(function* () {
      const installation = "ins_01m9xmrxykek4smfwnvtyfd85d";
      const seen = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(FakeEngine.layer({ installation }));
          const engine = yield* Effect.provideContext(Engine, context);
          const control = yield* Effect.provideContext(FakeEngine.FakeEngineControl, context);
          yield* control.failNext("list containers", 100, "offline");
          const reading = yield* Effect.forkChild(
            IdGuard.inEngine(engine, IdCounter.saltOf(installation)),
          );
          yield* TestClock.adjust(Duration.seconds(6));
          return yield* Fiber.join(reading);
        }),
      );
      assert.deepStrictEqual(seen, { seen: [], unchecked: true });
    }),
  );

  it.effect("counts without the engine when it accepts and never answers", () =>
    Effect.gen(function* () {
      const installation = "ins_01m9xmrxykek4smfwnvtyfd85d";
      const seen = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(FakeEngine.layer({ installation }));
          const engine = yield* Effect.provideContext(Engine, context);
          const silent = { ...engine, listContainers: () => Effect.never };
          const reading = yield* Effect.forkChild(
            IdGuard.inEngine(silent, IdCounter.saltOf(installation)),
          );
          yield* TestClock.adjust(Duration.seconds(6));
          return yield* Fiber.join(reading);
        }),
      );
      assert.deepStrictEqual(seen, { seen: [], unchecked: true });
    }),
  );

  it.effect(
    "counts without the folders when one never answers, and says when one is unreadable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = yield* root;
        const salt = IdCounter.saltOf(OTHER);
        yield* fs.makeDirectory(`${at.consoleDir}/unt_${ShortIds.suffixOf(7, salt)}`, {
          recursive: true,
        });
        const managed = `${at.managedDir}/unt_${ShortIds.suffixOf(8, salt)}`;
        yield* fs.makeDirectory(managed);
        yield* fs.writeFileString(`${managed}/mfl_${ShortIds.suffixOf(9, salt)}`, "secret");
        const refusal = (method: string, path: string) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method,
              pathOrDescriptor: path,
            }),
          );
        const withReads = (
          readDirectory: FileSystem.FileSystem["readDirectory"],
          stat: FileSystem.FileSystem["stat"] = fs.stat,
        ) =>
          Effect.provideService(IdGuard.inFolders({ ...at }, salt), FileSystem.FileSystem, {
            ...fs,
            readDirectory,
            stat,
          });
        // A dead mount: the listing never returns. What the others hold still counts.
        let listed = 0;
        const hung = yield* Effect.forkChild(
          withReads((dir, options) =>
            dir === at.backupsDir
              ? Effect.never
              : Effect.ensuring(
                  fs.readDirectory(dir, options),
                  Effect.sync(() => {
                    listed += 1;
                  }),
                ),
          ),
        );
        // The deadline passes once the seven other listings are back, in real time.
        yield* Effect.sync(() => listed).pipe(
          Effect.repeat({
            until: (count) => count >= 7,
            schedule: Schedule.spaced(Duration.millis(5)),
            times: 2000,
          }),
          TestClock.withLive,
        );
        yield* TestClock.adjust(Duration.seconds(6));
        const timedOut = yield* Fiber.join(hung);
        assert.deepStrictEqual(
          { ...timedOut, seen: [...timedOut.seen].sort((a, b) => a - b) },
          { seen: [7, 8, 9], unchecked: true },
        );
        // A folder listed but refused a stat, as in one without execute: what is in it is unread.
        const unstated = yield* withReads(fs.readDirectory, (path) =>
          path === managed ? refusal("stat", path) : fs.stat(path),
        );
        assert.deepStrictEqual(
          { ...unstated, seen: [...unstated.seen].sort((a, b) => a - b) },
          { seen: [7, 8], unchecked: true },
        );
        // A folder there and refused: what the others hold still counts, and the guard says so.
        const refused = yield* withReads((dir, options) =>
          dir === at.backupsDir ? refusal("readDirectory", dir) : fs.readDirectory(dir, options),
        );
        assert.deepStrictEqual(refused.unchecked, true);
        assert.sameMembers([...refused.seen], [7, 8, 9]);
        // One not there at all is empty, not unread, and so is an entry gone before its stat.
        yield* fs.remove(at.backupsDir, { recursive: true });
        const missing = yield* IdGuard.inFolders({ ...at }, salt);
        assert.deepStrictEqual(missing.unchecked, false);
        const vanished = yield* withReads(fs.readDirectory, (path) =>
          path === managed ? fs.stat(`${path}.gone`) : fs.stat(path),
        );
        assert.deepStrictEqual(
          { ...vanished, seen: [...vanished.seen].sort((a, b) => a - b) },
          { seen: [7, 8], unchecked: false },
        );
      }),
  );

  it.effect(
    "a new server never takes the ID, managed files or console of one the database forgot",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = yield* root;
        // Before the rewind: a server, its managed file holding a secret, its console.
        const [installation, unit, file] = yield* boot(at, all(at), (installation) =>
          Effect.map(
            Effect.all([Ids.make("unt"), Ids.make("mfl")], { concurrency: 1 }),
            ([unit, file]) => [installation, unit, file] as const,
          ),
        );
        yield* fs.makeDirectory(`${at.managedDir}/${unit}`, { recursive: true });
        yield* fs.writeFileString(`${at.managedDir}/${unit}/${file}`, "PASSWORD=old-org");
        yield* fs.makeDirectory(`${at.consoleDir}/${unit}`, { recursive: true });
        yield* fs.writeFileString(`${at.consoleDir}/${unit}/0`, "old-org output\n");

        // Without the folders, the counter would start over and mint that server's ID again.
        yield* rewind(at);
        const blind = yield* boot(at, {}, () => Ids.make("unt"));
        assert.strictEqual(blind, unit);

        // With them, past both IDs, and a gap for what left no trace.
        yield* rewind(at);
        const next = yield* boot(at, all(at), () => Ids.make("unt"));
        assert.notStrictEqual(next, unit);
        assert.isAbove(
          counterOf(installation, next),
          counterOf(installation, file) + IdCounter.GAP,
        );
        const leftovers = yield* Effect.all(
          [fs.exists(`${at.managedDir}/${next}`), fs.exists(`${at.consoleDir}/${next}`)],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(leftovers, [false, false]);

        // The console alone is enough.
        yield* fs.remove(`${at.managedDir}/${unit}`, { recursive: true });
        yield* rewind(at);
        const fromConsole = yield* boot(at, all(at), () => Ids.make("unt"));
        assert.notStrictEqual(fromConsole, unit);
      }),
  );

  it.effect("moves past a server the engine still runs after the whole root was rolled back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = yield* root;
      yield* boot(at, all(at), () => Ids.make("org"));
      // The snapshot: the root as it was, ids.next included.
      const kept = yield* fs.readFile(`${at.dataDir}/${IdCounter.FILE}`);
      const [installation, unit] = yield* boot(at, all(at), (installation) =>
        Effect.map(Ids.make("unt"), (unit) => [installation, unit] as const),
      );
      const server = (engine: Engine["Service"]) =>
        engine.createVolume({
          name: `alloco.${installation}.${unit}`,
          kind: "volume",
          labels: { [Label.installation]: installation, [Label.unit]: unit },
        });
      // Rolled back: without the engine's word the counter would mint that server's ID again.
      yield* fs.writeFile(`${at.dataDir}/${IdCounter.FILE}`, kept);
      const blind = yield* boot(at, all(at), () => Ids.make("unt"));
      assert.strictEqual(blind, unit);
      yield* fs.writeFile(`${at.dataDir}/${IdCounter.FILE}`, kept);
      const next = yield* boot(at, all(at), () => Ids.make("unt"), server);
      assert.isAbove(counterOf(installation, next), counterOf(installation, unit) + IdCounter.GAP);
    }),
  );

  it.effect(
    "a whole-root rollback the engine does not answer for: the gap once, cleared by the next boot that sees it all",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = yield* root;
        const file = `${at.dataDir}/${IdCounter.FILE}`;
        yield* boot(at, all(at), () => Ids.make("org"));
        const kept = yield* fs.readFile(file);
        // Five projects and their networks, then the root put back: database and ids.next both old.
        const [installation, projects] = yield* boot(at, all(at), (installation) =>
          Effect.map(
            Effect.forEach(Arr.range(1, 5), () => Ids.make("prj"), { concurrency: 1 }),
            (projects) => [installation, projects] as const,
          ),
        );
        const networks = (engine: Engine["Service"]) =>
          Effect.forEach(
            projects,
            (project) =>
              engine.createNetwork({
                name: `alloco.${installation}.${project}`,
                kind: "project-network",
                subnet: `10.42.${projects.indexOf(project)}.0/24`,
                labels: { [Label.installation]: installation, [Label.project]: project },
              }),
            { concurrency: 1 },
          );
        const last = Math.max(...Arr.map(projects, (project) => counterOf(installation, project)));
        // The engine answers: past all five.
        yield* fs.writeFile(file, kept);
        const seen = yield* boot(at, all(at), () => Ids.make("prj"), networks);
        assert.isAbove(counterOf(installation, seen), last + IdCounter.GAP);
        // The engine silent at that one boot: the gap all the same, and the mark.
        yield* fs.writeFile(file, kept);
        const blind = yield* clocked(
          boot(at, all(at), () => Ids.make("prj"), networks, { silent: true }),
        );
        assert.notInclude(projects, blind);
        assert.isAbove(counterOf(installation, blind), last + IdCounter.GAP);
        const marked = yield* fs.readFileString(file);
        assert.match(marked, / unchecked\n$/u);
        // Silent again: no second gap.
        const again = yield* clocked(
          boot(at, all(at), () => Ids.make("prj"), networks, { silent: true }),
        );
        assert.strictEqual(
          counterOf(installation, again),
          counterOf(installation, blind) + IdCounter.BLOCK,
        );
        // The engine back: nothing more to skip, and the mark goes.
        const back = yield* boot(at, all(at), () => Ids.make("prj"), networks);
        assert.strictEqual(
          counterOf(installation, back),
          counterOf(installation, again) + IdCounter.BLOCK,
        );
        const cleared = yield* fs.readFileString(file);
        assert.notMatch(cleared, /unchecked/u);
      }),
  );

  it.effect("a boot the engine did not answer for clears the mark once the engine answers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = yield* root;
      const file = `${at.dataDir}/${IdCounter.FILE}`;
      yield* boot(at, all(at), () => Ids.make("org"));
      const quiet = { silent: true };
      const [marked, cleared] = yield* clocked(
        boot(
          at,
          all(at),
          () =>
            Effect.gen(function* () {
              yield* Ids.make("prj");
              const marked = yield* fs.readFileString(file);
              quiet.silent = false;
              // The clock moves on while this waits, in real time, for the look after the boot.
              const cleared = yield* fs.readFileString(file).pipe(
                Effect.repeat({
                  until: (text) => !text.includes("unchecked"),
                  schedule: Schedule.spaced(Duration.millis(5)),
                  times: 400,
                }),
                TestClock.withLive,
              );
              return [marked, cleared] as const;
            }),
          () => Effect.void,
          quiet,
        ),
      );
      assert.match(marked, / unchecked\n$/u);
      assert.notInclude(cleared, "unchecked");
    }),
  );

  it.effect("asks a silent engine again without a warning each time", () =>
    Effect.gen(function* () {
      const at = yield* root;
      let warned = 0;
      const logger = Logger.make(({ message }) => {
        if (String(message) === "ids.rewind_unchecked") warned += 1;
      });
      yield* clocked(
        boot(
          at,
          all(at),
          () => Effect.sleep(Duration.minutes(3)),
          () => Effect.void,
          { silent: true },
        ),
      ).pipe(Effect.provide(Logger.layer([logger])));
      assert.strictEqual(warned, 1);
    }),
  );

  it.effect("never looks twice into a folder that does not answer, whatever the engine does", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = yield* root;
      let looks = 0;
      const dead: FileSystem.FileSystem = {
        ...fs,
        readDirectory: (dir, options) => {
          if (dir !== at.backupsDir) return fs.readDirectory(dir, options);
          looks += 1;
          return Effect.never;
        },
      };
      const text = yield* clocked(
        boot(
          at,
          all(at),
          () =>
            Effect.andThen(
              Effect.sleep(Duration.minutes(3)),
              fs.readFileString(`${at.dataDir}/${IdCounter.FILE}`),
            ),
          () => Effect.void,
          { silent: true },
        ),
      ).pipe(Effect.provideService(FileSystem.FileSystem, dead));
      assert.strictEqual(looks, 1);
      assert.match(text, / unchecked\n$/u);
    }),
  );
});
