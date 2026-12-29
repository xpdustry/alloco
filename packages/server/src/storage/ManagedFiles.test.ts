import { FileMode, Ids } from "@alloco/contract";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { containerGid, containerUid, hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type { SqlError } from "effect/sql";

import * as TestAccess from "#access/TestAccess.ts";
import { Variables } from "#catalog/Variables.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { KeyPatches } from "./KeyPatches.ts";
import { managedPathsIn, mutateInTx, placesOf } from "./ManagedFilePlacement.ts";
import { ManagedFiles } from "./ManagedFiles.ts";
import * as TestFiles from "./TestFiles.ts";

const { entryAt, gives, INPUTS, MiB, onNode, refuses, setUsage, textAt } = TestFiles;

const MANAGED = "/srv/managed";
const SECRET = "hunter2";
const USER = { uid: containerUid(1000), gid: containerGid(1000) };
const encoder = new TextEncoder();

const owned = (mode: number, id = 1000) => ({
  uid: hostUid(id),
  gid: hostGid(id),
  mode: FileMode.fromStat(mode),
});
const isAt = (path: string, expected: Readonly<Record<string, unknown>>) =>
  Effect.map(entryAt(path), (entry) => assert.deepInclude(entry, expected, path));

/** The managed files of a server whose `PASS` is secret, as its admin and its starts use them. */
const using = Effect.fn("using")(function* ({ admin, directory, unit }: TestFiles.Scene) {
  const files = yield* ManagedFiles;
  const host = yield* FakeHostControl;
  const commits = yield* CommitCoordinator;
  yield* TestFiles.setSecret(admin, unit, "PASS", SECRET);
  /** A change of the server's configuration, noting what it leaves to redact. */
  const change = (edit: (sql: WriteSql["Service"]) => Effect.Effect<unknown, SqlError.SqlError>) =>
    commits
      .commit(
        Effect.as(
          mutateInTx(
            unit,
            WriteSql.use((sql) => Effect.orDie(edit(sql))),
          ),
          {
            result: undefined,
          },
        ),
      )
      .pipe(Effect.orDie);
  const redact = Effect.orDie(files.redactDropped(unit, null));
  return {
    host,
    change,
    redact,
    /** A pass of its own, beside whatever runs now. */
    redacting: Effect.forkDetach(LockOrder.detached(redact)),
    create: (target: string, content = "p={{PASS}}") =>
      files.create(admin, unit, { target, content }),
    update: (id: Ids.ManagedFileId, content: string) => files.update(admin, unit, id, { content }),
    remove: (id: Ids.ManagedFileId) => files.delete(admin, unit, id),
    /** Drops a file while the disk refuses its redaction. */
    removeOwing: (id: Ids.ManagedFileId) =>
      Effect.andThen(
        Effect.andThen(host.failWrites(directory, "ENOSPC"), files.delete(admin, unit, id)),
        host.failWrites(directory, undefined),
      ),
    start: files.writeIntoVolumes(unit, INPUTS),
    mountAt: (target: string) => change((sql) => sql`UPDATE mount SET target = ${target}`),
    pending: TestAccess.select`SELECT rel_path FROM file_redaction ORDER BY 1`,
  };
});

const KINDS = [
  "a secret over a person's file",
  "a plain render over a person's file",
  "a plain render over an older secret",
  "a secret over an older one still to redact",
  "a secret over its own older one",
] as const;
const POINTS = ["before the mark", "between mark and write", "between write and finish", "after"];
const CHANGES = [
  "delete",
  "edit",
  "move",
  "unmount",
  "read-only",
  "failed write",
  "write that lands, then fails",
  "delete and a failed write",
  "cancelled start",
  "operation's redaction",
  "node stop",
] as const;
/** Changes to the write itself, which come only at the write. */
const ON_WRITE = new Set<string>([
  "failed write",
  "write that lands, then fails",
  "delete and a failed write",
]);
const TAKEN_AWAY = new Set<string>(["delete", "move", "unmount", "read-only"]);
const LANDINGS = KINDS.flatMap((kind) =>
  POINTS.flatMap((point) =>
    CHANGES.filter((change) => {
      if (ON_WRITE.has(change)) return point === "between mark and write";
      return point !== "after" || (change !== "node stop" && change !== "cancelled start");
    }).map((change) => ({ kind, point, change })),
  ),
);

layer(TestStore.platform, { buildPerTest: true })("Managed files", (it) => {
  /**
   * Every change at every point of a landing (mark, write, finish) keeps three promises:
   * 1. A rendered secret on disk is marked on its file, or owed a redaction.
   * 2. A person's file that no render landed over is never redacted. Only a node that stopped
   *    between the mark and the end of the write cannot tell.
   * 3. A start that goes ahead leaves the render of every file still placed there.
   */
  it.effect.each(LANDINGS)("$kind, with a $change $point", ({ kind, point, change }) =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, directory, unit, volume } = scene;
        const files = yield* ManagedFiles;
        const readDb = yield* ReadDb;
        const commits = yield* CommitCoordinator;
        const use = yield* using(scene);
        const { host } = use;
        const path = `${directory}/sub/z.conf`;
        const target = "/data/sub/z.conf";
        const text = Effect.map(entryAt(path), (entry) =>
          entry?.type === "file" ? new TextDecoder().decode(entry.content) : "",
        );
        const isPersons = kind.endsWith("a person's file");
        const isPlain = kind.startsWith("a plain render");
        const render = isPlain ? "p=plain" : `p=${SECRET}`;
        yield* host.addDirectory(`${directory}/sub`);
        if (isPersons) yield* host.addFile(path, encoder.encode("mine"));
        else {
          const older = yield* use.create(target, "old={{PASS}}");
          yield* use.start;
          if (kind.endsWith("still to redact")) yield* use.removeOwing(older.id);
        }
        const listed = yield* files.list(admin, unit);
        const template = isPlain ? "p=plain" : "p={{PASS}}";
        const [older] = listed.value;
        const made =
          older === undefined
            ? yield* use.create(target, template)
            : yield* use.update(older.id, template);

        const covered = Effect.gen(function* () {
          const content = yield* text;
          if (!content.includes(SECRET)) return;
          const places = yield* readDb.read(placesOf(unit));
          const isMarked = places.some(
            (place) =>
              place.volumeId === volume.id &&
              place.relPath === "sub/z.conf" &&
              place.renderedSecret,
          );
          const owed = yield* use.pending.pipe(Effect.provideService(ReadDb, readDb));
          assert.isTrue(isMarked || owed.length > 0, "a secret on disk is marked or owed");
        }).pipe(Effect.orDie);
        const drop = use.change((sql) => sql`DELETE FROM managed_file WHERE id = ${made.id}`);
        const failing = (errno: "ENOSPC" | "EIO") => {
          later.push(host.failWrites(directory, undefined));
          return host.failWrites(directory, errno);
        };
        /** What a change leaves to run after the landing, as it waits for the volume. */
        const later: Array<Effect.Effect<unknown>> = [];
        let start: Fiber.Fiber<unknown, unknown> | undefined;
        const changes: Record<(typeof CHANGES)[number], Effect.Effect<unknown>> = {
          delete: drop,
          edit: Effect.orDie(use.update(made.id, "p=edited")),
          move: use.mountAt("/data/sub"),
          unmount: use.change((sql) => sql`DELETE FROM mount`),
          "read-only": use.change((sql) => sql`UPDATE mount SET read_only = 1`),
          "failed write": Effect.suspend(() => failing("ENOSPC")),
          // As a folder sync that fails after the rename.
          "write that lands, then fails": Effect.andThen(
            host.addFile(path, encoder.encode(render)),
            Effect.suspend(() => failing("EIO")),
          ),
          "delete and a failed write": Effect.andThen(
            drop,
            Effect.suspend(() => failing("ENOSPC")),
          ),
          "cancelled start": Effect.suspend(() =>
            start === undefined ? Effect.void : Effect.forkDetach(Fiber.interrupt(start)),
          ),
          "operation's redaction": Effect.gen(function* () {
            const operation = yield* TestFiles.holdVolume(volume.id).pipe(
              Effect.provideService(CommitCoordinator, commits),
              Effect.orDie,
            );
            yield* drop;
            const redaction = yield* Effect.forkDetach(
              LockOrder.detached(files.redactDropped(unit, operation)),
            );
            later.push(
              Effect.orDie(Fiber.join(redaction)),
              use.change((sql) => sql`DELETE FROM operation_lock`),
            );
          }),
          "node stop": Effect.die("node stopped"),
        };
        const happen = Effect.gen(function* () {
          yield* covered;
          yield* changes[change];
          // A redaction or an interruption gets its turn now, if nothing holds it back.
          yield* Effect.yieldNow;
          if (TAKEN_AWAY.has(change) || change === "delete and a failed write") {
            later.push(use.redact);
          }
          yield* covered;
        }).pipe(
          Effect.provideService(CommitCoordinator, commits),
          Effect.provideService(FakeHostControl, host),
        );

        if (point === "before the mark") yield* host.interceptOnce("statPath", path, happen);
        if (point === "between mark and write") {
          yield* host.interceptOnce("writeFileAt", path, happen);
        }
        if (point === "between write and finish") {
          yield* host.interceptOnce("invalidateDiskUsageCache", directory, happen);
        }
        start = yield* Effect.forkChild(LockOrder.detached(use.start));
        const started = yield* Fiber.await(start);
        const isLanded = (yield* text) === render;
        if (change === "edit") assert.isTrue(Exit.isSuccess(started), "an edit fails no start");
        if (point === "before the mark" && TAKEN_AWAY.has(change)) assert.isFalse(isLanded);
        const places = yield* readDb.read(placesOf(unit));
        const isPlaced = places.some((place) => place.relPath === "sub/z.conf");
        if (Exit.isSuccess(started) && isPlaced) assert.isTrue(isLanded, "the start landed it");
        if (point === "after") yield* happen;
        for (const effect of later) yield* effect;
        yield* covered;

        yield* use.remove(made.id).pipe(Effect.catchTags({ NotFound: () => Effect.void }));
        yield* use.redact;
        const left = yield* text;
        assert.notInclude(left, SECRET);
        const isUnknown = change === "node stop" && point === "between mark and write";
        if (isPersons && !isLanded && !isUnknown) assert.strictEqual(left, "mine");
      }),
    ),
  );

  it.effect("outside a volume are bound from memory, a secret one for its server only", () =>
    onNode(
      (scene) =>
        Effect.gen(function* () {
          const { unit } = scene;
          const files = yield* ManagedFiles;
          const { create, host, remove } = yield* using(scene);
          const plain = yield* create("/etc/ops.json", "[]");
          const secret = yield* create("/etc/rcon.conf");
          yield* refuses(files.verifySources(unit), { _tag: "NotFound" });
          const materialize = files.materialize(unit, INPUTS, USER);
          yield* host.setInMemory(MANAGED, false);
          yield* refuses(materialize, { _tag: "Conflict", code: "unit_not_startable" });
          yield* gives(textAt(`${MANAGED}/${unit}`), undefined);
          yield* host.setInMemory(MANAGED, true);
          const mounts = yield* materialize;
          assert.deepStrictEqual(
            mounts.map(({ containsSecret, mount }) => [mount.target, containsSecret]),
            [
              ["/etc/ops.json", false],
              ["/etc/rcon.conf", true],
            ],
          );
          yield* files.verifySources(unit);
          const plainAt = `${MANAGED}/${unit}/${plain.id}`;
          const secretAt = `${MANAGED}/${unit}/${secret.id}`;
          yield* isAt(`${MANAGED}/${unit}`, owned(0o700, 0));
          yield* isAt(plainAt, owned(0o644, 0));
          yield* isAt(secretAt, owned(0o400));
          yield* gives(textAt(secretAt), `p=${SECRET}`);
          yield* files.update(scene.admin, unit, plain.id, { executable: true });
          yield* files.update(scene.admin, unit, secret.id, { executable: true });
          yield* materialize;
          yield* isAt(plainAt, owned(0o755, 0));
          yield* isAt(secretAt, owned(0o500));

          // A start never binds a source of an older folder, or one that is no longer a file.
          yield* refuses(files.verifySources(unit, [`/old/${unit}/${plain.id}`]), {
            _tag: "NotFound",
          });
          yield* remove(secret.id);
          yield* gives(textAt(secretAt), undefined);
          yield* host.removeEntry(plainAt);
          yield* host.addDirectory(plainAt);
          yield* refuses(files.verifySources(unit), { _tag: "NotFound" });
        }),
      { managedDir: MANAGED },
    ),
  );

  it.effect("inside a volume are written at each start as its owner, and stay when dropped", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { directory, unit, volume } = scene;
        const { create, host, remove, start } = yield* using(scene);
        const plain = yield* create("/data/ops.json", "[]");
        yield* create("/data/config/rcon.conf");
        const mounts = yield* (yield* ManagedFiles).materialize(unit, INPUTS, USER);
        assert.deepStrictEqual(mounts, []);
        yield* start;
        yield* isAt(`${directory}/config`, { type: "directory", ...owned(0o755) });
        yield* isAt(`${directory}/ops.json`, owned(0o644));
        yield* isAt(`${directory}/config/rcon.conf`, owned(0o400));
        yield* gives(textAt(`${directory}/config/rcon.conf`), `p=${SECRET}`);
        const readDb = yield* ReadDb;
        yield* gives(readDb.read(managedPathsIn(volume.id)), ["config/rcon.conf", "ops.json"]);
        yield* host.addFile(`${directory}/ops.json`, encoder.encode("[1]"));
        yield* start;
        yield* gives(textAt(`${directory}/ops.json`), "[]");
        yield* remove(plain.id);
        yield* gives(textAt(`${directory}/ops.json`), "[]");
        yield* gives(readDb.read(managedPathsIn(volume.id)), ["config/rcon.conf"]);
      }),
    ),
  );

  it.effect("are refused where they cannot be saved", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { create } = yield* using(scene);
        const patches = yield* KeyPatches;
        const patch = (target: string, value = "x") =>
          patches.set(scene.admin, scene.unit, {
            target,
            format: "properties",
            entries: [{ key: "a", value }],
          });
        yield* patch("/data/patched.properties");
        yield* create("/data/managed.properties", "");
        yield* refuses(create("/data/patched.properties"), { _tag: "Conflict" });
        yield* refuses(patch("/data/managed.properties"), { _tag: "Conflict" });
        yield* refuses(create("/data/big", "x".repeat(4 * MiB + 1)), { _tag: "Invalid" });
        yield* refuses(create("/data/syntax", "{{a.b}}"), { _tag: "TemplateError" });
        const secret = yield* Effect.flip(patch("/data/secret.properties", "{{PASS}}"));
        assert.include(secret.message, "{{PASS}} is a secret");
        // Every job on a volume sweeps the names alloco keeps at its root.
        const kept = "This name is reserved for alloco. Choose another path.";
        yield* refuses(create("/data/.alloco-1.tmp"), { detail: `.alloco-1.tmp: ${kept}` });
        yield* refuses(create("/data/.alloco-x/y"), { detail: `.alloco-x/y: ${kept}` });
        yield* refuses(patch("/data/.alloco-1.tmp"), { detail: `/data/.alloco-1.tmp: ${kept}` });
        yield* create("/data/cfg/.alloco-1.tmp");
      }),
    ),
  );

  it.effect.each([
    ["/data/link.json", "it passes through a symbolic link"],
    ["/data/out/hosts", "it passes through a symbolic link"],
    ["/data/folder", "a directory is in the way"],
    ["/data/file/inner.json", "a parent path is a file, not a folder. Choose another path."],
    ["/data", "the volume's own mount point"],
    ["/data/.alloco-1.tmp", "this name is reserved for alloco. Choose another path."],
    ["/maps/a.json", "the server mounts this volume read-only"],
  ] as const)("keep a server from starting where %s cannot be written", ([target, reason]) =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { create, host, start } = yield* using(scene);
        const maps = yield* TestFiles.addVolume(scene, "maps");
        yield* TestFiles.prepare(scene.admin, maps);
        yield* TestFiles.mount(scene.unit, maps.id, { target: "/maps", readOnly: true });
        yield* host.addSymlink(`${scene.directory}/link.json`, "/etc/passwd");
        yield* host.addSymlink(`${scene.directory}/out`, "/etc");
        yield* host.addDirectory(`${scene.directory}/folder`);
        yield* host.addFile(`${scene.directory}/file`);
        // A save refuses some of these. A change of mounts can still bring a file there.
        yield* create("/data/saved", "{}");
        yield* TestFiles.tamper((sql) => sql`UPDATE managed_file SET target = ${target}`);
        yield* refuses(start, { _tag: "FilesPathRefused", path: target, reason });
        yield* gives(textAt(`${scene.directory}/link.json`), "symlink");
        yield* gives(textAt("/etc/hosts"), undefined);
      }),
    ),
  );

  it.effect("need room in the volume, and one inode only if they are new", () =>
    onNode(
      (scene) =>
        Effect.gen(function* () {
          const { directory, volume } = scene;
          const { create, host, remove, start } = yield* using(scene);
          yield* host.addFile(`${directory}/mine.conf`, encoder.encode("mine"));
          const plain = yield* create("/data/mine.conf", "p");
          yield* setUsage(directory, { bytesUsed: 0, inodesUsed: inodeCapOf(volume.capBytes) });
          yield* start;
          yield* remove(plain.id);
          const fresh = yield* create("/data/fresh.conf");
          yield* refuses(start, { _tag: "FilesOverDiskLimit" });
          yield* gives(textAt(`${directory}/fresh.conf`), undefined);
          yield* remove(fresh.id);
        }),
      { softQuota: true },
    ),
  );

  it.effect("dropped from configuration are redacted, but only where a secret landed", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, directory, unit } = scene;
        const variables = yield* Variables;
        const { create, host, pending, remove, start } = yield* using(scene);
        const set = (key: string, kind: "value" | "secret", value: string) =>
          variables.edit(admin, { kind: "unit", id: unit }, [{ op: "set", key, kind, value }]);
        yield* set("LEVEL", "value", "world");
        yield* set("GONE", "secret", SECRET);
        const at = (name: string) => `${directory}/${name}`;
        yield* host.addFile(at("unstarted"), encoder.encode("mine"));
        const made = [
          yield* create("/data/edited"),
          yield* create("/data/filled", "level={{LEVEL}}\np={{PASS}}\non={{ALLOCO_SERVER}}\n"),
          yield* create("/data/linked"),
          yield* create("/data/orphan", "p={{GONE}}"),
          yield* create("/data/plain", "hello"),
          yield* create("/data/folder"),
        ];
        yield* start;
        // The server edited one, and put a link in place of another.
        yield* host.addFile(at("edited"), encoder.encode(`x=1\np=${SECRET}`), owned(0o600));
        yield* host.removeEntry(at("linked"));
        yield* host.addSymlink(at("linked"), "/etc/passwd");
        yield* host.removeEntry(at("folder"));
        yield* host.addDirectory(at("folder"));
        yield* variables.edit(admin, { kind: "unit", id: unit }, [{ op: "remove", key: "GONE" }]);
        const unstarted = yield* create("/data/unstarted");
        for (const { id } of [...made, unstarted]) yield* remove(id);

        yield* gives(textAt(at("edited")), "p=<REDACTED_BY_ALLOCO>");
        yield* isAt(at("edited"), owned(0o600));
        yield* gives(textAt(at("folder")), "directory");
        yield* gives(
          textAt(at("filled")),
          "level=world\np=<REDACTED_BY_ALLOCO>\non={{ALLOCO_SERVER}}\n",
        );
        yield* gives(textAt(at("linked")), "symlink");
        yield* gives(textAt(at("orphan")), "p={{GONE}}");
        yield* gives(textAt(at("plain")), "hello");
        yield* gives(textAt(at("unstarted")), "mine");
        yield* gives(pending, []);
      }),
    ),
  );

  it.effect("that were secret are the server's to keep once a plain render landed", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { create, host, remove, start, update } = yield* using(scene);
        const made = yield* create("/data/x");
        yield* start;
        yield* update(made.id, "plain");
        yield* start;
        yield* host.addFile(`${scene.directory}/x`, encoder.encode("edited by the server"));
        yield* remove(made.id);
        yield* gives(textAt(`${scene.directory}/x`), "edited by the server");
      }),
    ),
  );

  it.effect("owed a redaction stay owed until redacted or until a plain render lands", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { create, pending, redact, remove, removeOwing, start } = yield* using(scene);
        const [text, other] = ["x", "y"].map((name) => textAt(`${scene.directory}/${name}`));
        const secret = yield* create("/data/x");
        const second = yield* create("/data/y");
        yield* start;
        yield* removeOwing(secret.id);
        yield* removeOwing(second.id);
        yield* gives(pending, [["x"], ["y"]]);
        const unlanded = yield* create("/data/y", "plain");
        yield* remove(unlanded.id);
        yield* redact;
        if (other !== undefined) yield* gives(other, "p=<REDACTED_BY_ALLOCO>");

        const again = yield* create("/data/x");
        yield* start;
        yield* removeOwing(again.id);
        const plain = yield* create("/data/x", "plain");
        yield* start;
        yield* gives(pending, []);
        yield* remove(plain.id);
        yield* redact;
        if (text !== undefined) yield* gives(text, "plain");
      }),
    ),
  );

  it.effect("are redacted though one of them cannot be written", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { directory, unit } = scene;
        const files = yield* ManagedFiles;
        const { create, host, pending, removeOwing, start } = yield* using(scene);
        const made = [yield* create("/data/a"), yield* create("/data/b")];
        yield* start;
        for (const { id } of made) yield* removeOwing(id);
        const fails = (name: string, errno: "EPERM" | undefined) =>
          host.interceptOnce(
            "writeFileAt",
            `${directory}/${name}`,
            host.failWrites(directory, errno),
          );
        yield* fails("a", "EPERM");
        yield* fails("b", undefined);
        yield* refuses(files.redactDropped(unit, null), { _tag: "HostFsError" });
        yield* gives(pending, [["a"]]);
        yield* gives(textAt(`${directory}/b`), "p=<REDACTED_BY_ALLOCO>");
      }),
    ),
  );

  it.effect("are redacted where another file takes their path in a move", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { create, mountAt, redact, remove, start } = yield* using(scene);
        yield* create("/data/x");
        const plain = yield* create("/srv/x", "plain");
        yield* start;
        yield* mountAt("/srv");
        yield* redact;
        yield* remove(plain.id);
        yield* redact;
        yield* gives(textAt(`${scene.directory}/x`), "p=<REDACTED_BY_ALLOCO>");
      }),
    ),
  );

  it.effect("never redact a person's file a move brings them to", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { create, host, mountAt, redact, remove, start } = yield* using(scene);
        yield* mountAt("/data/x");
        const moved = yield* create("/data/x/x");
        yield* create("/data/x/y/x", "plain");
        yield* start;
        yield* mountAt("/data/x/y");
        yield* start;
        yield* host.addDirectory(`${scene.directory}/x`);
        yield* host.addFile(`${scene.directory}/x/x`, encoder.encode("mine"));
        yield* mountAt("/data");
        yield* remove(moved.id);
        yield* redact;
        yield* gives(textAt(`${scene.directory}/x/x`), "mine");
      }),
    ),
  );

  it.effect.each(["writeFileAt", "invalidateDiskUsageCache"] as const)(
    "keep a render whose path was dropped and managed again meanwhile (%s)",
    (during) =>
      onNode((scene) =>
        Effect.gen(function* () {
          const { change, create, host, redacting, start } = yield* using(scene);
          const path = `${scene.directory}/x`;
          yield* create("/data/x");
          let redaction: Fiber.Fiber<void> | undefined;
          yield* host.interceptOnce(
            during,
            during === "writeFileAt" ? path : scene.directory,
            Effect.gen(function* () {
              yield* change((sql) => sql`UPDATE mount SET read_only = 1`);
              redaction = yield* redacting;
              yield* Effect.repeat(Effect.yieldNow, { times: 50 });
              yield* change((sql) => sql`UPDATE mount SET read_only = 0`);
            }),
          );
          yield* start;
          if (redaction !== undefined) yield* Fiber.join(redaction);
          yield* gives(textAt(path), `p=${SECRET}`);
        }),
      ),
  );

  it.effect("are redacted once, though two passes were asked for it", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { change, create, host, redacting, start } = yield* using(scene);
        yield* create("/data/a");
        yield* create("/data/b");
        yield* start;
        yield* change((sql) => sql`DELETE FROM managed_file`);
        const at = yield* Deferred.make<void>();
        const held = yield* Deferred.make<void>();
        yield* host.interceptOnce(
          "writeFileAt",
          `${scene.directory}/a`,
          Effect.andThen(Deferred.succeed(at, undefined), Deferred.await(held)),
        );
        const first = yield* redacting;
        yield* Deferred.await(at);
        const second = yield* redacting;
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(first);
        yield* gives(textAt(`${scene.directory}/b`), "p=<REDACTED_BY_ALLOCO>");
        yield* host.addFile(`${scene.directory}/b`, encoder.encode("mine"));
        yield* Fiber.join(second);
        yield* gives(textAt(`${scene.directory}/b`), "mine");
      }),
    ),
  );
});

layer(TestStore.platform, { buildPerTest: true })("Key patches", (it) => {
  it.effect("set their keys at every start, and warn of the files they cannot reach", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, directory, unit } = scene;
        const patches = yield* KeyPatches;
        const { host } = yield* using(scene);
        const properties = `${directory}/server.properties`;
        yield* host.addFile(properties, encoder.encode("# kept\nmotd=old\n"), owned(0o600));
        yield* host.addDirectory(`${directory}/config`);
        yield* patches.set(admin, unit, {
          target: "/data/server.properties",
          format: "properties",
          entries: [
            { key: "motd", value: "{{ALLOCO_SERVER}}{{SUFFIX}}" },
            { key: "port", value: 25_566 },
          ],
        });
        for (const target of ["/data/config/paper.yml", "/data/outside/x.yml", "/etc/x.yml"]) {
          const entries = [{ key: "a.b", value: 8 }];
          yield* patches.set(admin, unit, { target, format: "yaml", entries });
        }
        const apply = patches.apply(unit, { ...INPUTS, optional: new Set(["SUFFIX"]) });
        const report = yield* apply;
        assert.deepStrictEqual(report.files, [
          { target: "/data/config/paper.yml", applied: ["a.b"], written: true },
          { target: "/data/outside/x.yml", applied: [], written: false },
          { target: "/data/server.properties", applied: ["motd", "port"], written: true },
          { target: "/etc/x.yml", applied: [], written: false },
        ]);
        assert.deepStrictEqual(
          report.warnings.map(({ target }) => target),
          ["/data/outside/x.yml", "/etc/x.yml"],
        );
        yield* gives(textAt(properties), "# kept\nmotd=paper\nport=25566\n");
        yield* isAt(properties, owned(0o600));
        yield* gives(textAt(`${directory}/config/paper.yml`), "a:\n  b: 8\n");
        yield* isAt(`${directory}/config/paper.yml`, owned(0o644));
        const unchanged = yield* apply;
        assert.isFalse(unchanged.files.some(({ written }) => written));
        yield* host.addFile(properties, encoder.encode("motd=edited\n"), owned(0o600));
        yield* apply;
        yield* gives(textAt(properties), "motd=paper\nport=25566\n");

        yield* TestFiles.mountReadOnly(unit);
        yield* host.addFile(properties, encoder.encode("motd=edited\n"));
        const { warnings } = yield* apply;
        assert.deepInclude(warnings, {
          target: "/data/server.properties",
          key: null,
          reason: "/data/server.properties: the server mounts this volume read-only",
        });
        yield* gives(textAt(properties), "motd=edited\n");
      }),
    ),
  );
});
