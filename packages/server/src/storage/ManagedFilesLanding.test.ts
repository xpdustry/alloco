import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { SqlClient, type SqlError } from "effect/sql";

import * as TestAccess from "#access/TestAccess.ts";
import { Variables } from "#catalog/Variables.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { ManagedFiles, placesOf, recordRedactions } from "./ManagedFiles.ts";
import { onNode, type Scene } from "./TestFiles.ts";

/**
 * Every ordering of a landing (mark, write, finish) with every change that can come between, as
 * `landInVolume` promises:
 * 1. A rendered secret on disk has a marked file row placed there, or a pending redaction.
 * 2. A person's file that no render landed over is never redacted, except after a node stopped
 *    between the mark and the end of the write (nothing on disk says whether it landed). A start
 *    cancelled there, with the node alive, is no exception.
 * 3. A start that goes ahead leaves the render in place of every file still placed there.
 */

const INPUTS = {
  builtins: { server: "paper", project: "games", domain: null, url: null, ports: {} },
};
const SECRET = "hunter2";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

/** Changes to the write itself. */
const ON_WRITE = new Set<string>([
  "failed write",
  "write that lands, then fails",
  "delete and a failed write",
]);
/** Changes after which the file no longer lands there, writable. */
const TAKEN_AWAY = new Set<string>(["delete", "move", "unmount", "read-only"]);

const CASES = KINDS.flatMap((kind) =>
  POINTS.flatMap((point) =>
    CHANGES.flatMap((change) =>
      // A write fails at the write; a node stopped after the landing changes nothing.
      (ON_WRITE.has(change) && point !== "between mark and write") ||
      ((change === "node stop" || change === "cancelled start") && point === "after")
        ? []
        : [{ kind, point, change }],
    ),
  ),
);

const run = <A, E>(
  commits: CommitCoordinator["Service"],
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
) => commits.commit(Effect.as(effect, { result: undefined })).pipe(Effect.orDie);

layer(TestStore.platform, { buildPerTest: true })("managed file landings", (it) => {
  it.effect.each(CASES)("$kind, with a $change $point", ({ kind, point, change }) =>
    onNode(({ admin, unit, volume, directory }: Scene) =>
      Effect.gen(function* () {
        const files = yield* ManagedFiles;
        const host = yield* FakeHostControl;
        const commits = yield* CommitCoordinator;
        const readDb = yield* ReadDb;
        const operation = yield* Ids.make("op");
        const path = `${directory}/sub/z.conf`;
        const textAt = (at: string) =>
          Effect.map(host.entry(at), (entry) =>
            entry?.type === "file" ? decoder.decode(entry.content) : "<none>",
          );
        const text = textAt(path);
        yield* (yield* Variables).edit(admin, { kind: "unit", id: unit }, [
          { op: "set", key: "PASS", kind: "secret", value: SECRET },
        ]);
        // Two bystanders no landing of another file may touch: a secret dropped while the disk
        // refused its redaction, and a secret file that lands in no volume.
        const pending = yield* files.create(admin, unit, {
          target: "/data/sub/pending.conf",
          content: "q={{PASS}}",
          templated: true,
        });
        const unplaced = yield* files.create(admin, unit, {
          target: "/elsewhere/z.conf",
          content: "p={{PASS}}",
          templated: true,
        });
        yield* files.writeIntoVolumes(unit, INPUTS);
        yield* host.failWrites(directory, "ENOSPC");
        yield* files.delete(admin, unit, pending.id);
        yield* host.failWrites(directory, undefined);
        const owed = yield* textAt(`${directory}/sub/pending.conf`);
        assert.strictEqual(owed, `q=${SECRET}`);

        const persons = kind.endsWith("a person's file");
        if (persons) yield* host.addFile(path, encoder.encode("mine"));
        if (kind === "a secret over an older one still to redact") {
          // An older file's secret, dropped while the disk refused its redaction.
          const older = yield* files.create(admin, unit, {
            target: "/data/sub/z.conf",
            content: "old={{PASS}}",
            templated: true,
          });
          yield* files.writeIntoVolumes(unit, INPUTS);
          yield* host.failWrites(directory, "ENOSPC");
          yield* files.delete(admin, unit, older.id);
          yield* host.failWrites(directory, undefined);
        }
        const made = yield* files.create(admin, unit, {
          target: "/data/sub/z.conf",
          content: kind === "a plain render over a person's file" ? "p=plain" : "p={{PASS}}",
          templated: true,
        });
        if (kind === "a plain render over an older secret") {
          // An earlier start landed the secret; the template no longer names it.
          yield* files.writeIntoVolumes(unit, INPUTS);
          yield* files.update(admin, unit, made.id, { content: "p=plain" });
        }
        if (kind === "a secret over its own older one") {
          yield* files.update(admin, unit, made.id, { content: "old={{PASS}}" });
          yield* files.writeIntoVolumes(unit, INPUTS);
          yield* files.update(admin, unit, made.id, { content: "p={{PASS}}" });
        }
        if (kind === "a secret over an older one still to redact") {
          const waiting =
            yield* TestAccess.select`SELECT rel_path FROM file_redaction ORDER BY 1`.pipe(
              Effect.provideService(ReadDb, readDb),
            );
          assert.deepStrictEqual(waiting, [["sub/pending.conf"], ["sub/z.conf"]]);
        }
        const render = kind.startsWith("a plain render") ? "p=plain" : `p=${SECRET}`;

        /** Promise 1, at this instant. */
        const covered = Effect.gen(function* () {
          if (!(yield* text).includes(SECRET)) return;
          const places = yield* readDb.read(placesOf(unit));
          const marked = places.some(
            (place) =>
              place.volumeId === volume.id &&
              place.relPath === "sub/z.conf" &&
              place.redacted !== null,
          );
          const waiting = yield* TestAccess.select`
            SELECT 1 FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = 'sub/z.conf'
          `.pipe(Effect.provideService(ReadDb, readDb));
          assert.isTrue(marked || waiting.length > 0, "a secret on disk is marked or pending");
        });
        /** A change to the unit's files or mounts, committed as the real one does. */
        const dropping = (
          edit: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>,
        ) =>
          run(
            commits,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const before = yield* placesOf(unit);
              yield* edit(sql);
              yield* recordRedactions(unit, before);
            }),
          );
        // What each change leaves to run once the landing is through: the redaction it asks for
        // waits for the volume's write gate.
        const later: Array<Effect.Effect<unknown>> = [];
        let start: Fiber.Fiber<unknown, unknown> | undefined;
        const redactLater = () => later.push(Effect.orDie(files.redactDropped(unit, null)));
        const happen = Effect.gen(function* () {
          yield* covered;
          switch (change) {
            case "delete":
              yield* dropping((sql) => sql`DELETE FROM managed_file WHERE id = ${made.id}`);
              redactLater();
              break;
            case "edit":
              yield* files.update(admin, unit, made.id, { content: "p=edited" });
              break;
            case "move":
              yield* dropping(
                (sql) => sql`UPDATE mount SET target = '/data/sub' WHERE unit_id = ${unit}`,
              );
              redactLater();
              break;
            case "unmount":
              yield* dropping((sql) => sql`DELETE FROM mount WHERE unit_id = ${unit}`);
              redactLater();
              break;
            case "read-only":
              yield* dropping((sql) => sql`UPDATE mount SET read_only = 1 WHERE unit_id = ${unit}`);
              redactLater();
              break;
            case "failed write":
              yield* host.failWrites(directory, "ENOSPC");
              later.push(host.failWrites(directory, undefined));
              break;
            case "write that lands, then fails":
              // As a folder sync that fails after the rename.
              yield* host.addFile(path, encoder.encode(render));
              yield* host.failWrites(directory, "EIO");
              later.push(host.failWrites(directory, undefined));
              break;
            case "delete and a failed write":
              yield* dropping((sql) => sql`DELETE FROM managed_file WHERE id = ${made.id}`);
              yield* host.failWrites(directory, "ENOSPC");
              later.push(host.failWrites(directory, undefined));
              redactLater();
              break;
            case "cancelled start":
              // Stop pressed during the start: its fiber is told to end, and the node lives on.
              if (start !== undefined) yield* Effect.forkDetach(Fiber.interrupt(start));
              yield* Effect.yieldNow;
              break;
            case "operation's redaction": {
              // An operation holding the volume drops the file and redacts it itself.
              yield* dropping((sql) =>
                Effect.andThen(
                  sql`
                    INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
                    VALUES (${operation}, 'unit.update', 'system', 'running', ${`unit:${unit}`},
                      '{"input":null}', 0)
                  `,
                  sql`
                    INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
                    VALUES (${`vol:${volume.id}`}, ${operation}, 0)
                  `,
                ).pipe(Effect.andThen(sql`DELETE FROM managed_file WHERE id = ${made.id}`)),
              );
              const redaction = yield* Effect.forkDetach(
                LockOrder.detached(files.redactDropped(unit, operation)),
              );
              // Its turn comes now, if nothing holds it back.
              yield* Effect.yieldNow;
              later.push(
                Effect.andThen(
                  Effect.orDie(Fiber.join(redaction)),
                  run(
                    commits,
                    SqlClient.SqlClient.use((sql) => sql`DELETE FROM operation_lock`),
                  ),
                ),
              );
              break;
            }
            case "node stop":
              return yield* Effect.die("node stopped");
          }
          yield* covered;
        }).pipe(Effect.orDie);

        if (point === "before the mark") yield* host.interceptOnce("statPath", path, happen);
        if (point === "between mark and write")
          yield* host.interceptOnce("writeFileAt", path, happen);
        if (point === "between write and finish") {
          yield* host.interceptOnce("invalidateDiskUsageCache", directory, happen);
        }
        start = yield* Effect.forkChild(LockOrder.detached(files.writeIntoVolumes(unit, INPUTS)));
        const started = yield* Fiber.await(start);
        const landed = (yield* text) === render;
        if (change === "edit") assert.isTrue(Exit.isSuccess(started), "an edit fails no start");
        if (point === "before the mark" && TAKEN_AWAY.has(change)) assert.isFalse(landed);
        // Promise 3: a start that went ahead left the render of each file still placed there.
        const placed = (yield* readDb.read(placesOf(unit))).some(
          (place) => place.relPath === "sub/z.conf",
        );
        if (Exit.isSuccess(started) && placed) assert.isTrue(landed, "the start landed the file");
        if (point === "after") yield* happen;
        yield* covered;
        for (const effect of later) yield* effect;
        yield* covered;

        // The file is dropped in the end: its secret goes, and only a render's bytes are redacted.
        yield* files
          .delete(admin, unit, made.id)
          .pipe(Effect.catchTags({ NotFound: () => Effect.void }));
        yield* files.redactDropped(unit, null);
        const left = yield* text;
        assert.notInclude(left, SECRET);
        const stoppedMidWrite = change === "node stop" && point === "between mark and write";
        if (persons && !landed && !stoppedMidWrite) assert.strictEqual(left, "mine");
        const settled = yield* textAt(`${directory}/sub/pending.conf`);
        assert.notInclude(settled, SECRET);
        const marks = yield* TestAccess.select`
          SELECT rendered_secret FROM managed_file WHERE id = ${unplaced.id}
        `.pipe(Effect.provideService(ReadDb, readDb));
        assert.deepStrictEqual(marks, [[0]], "a file that never landed is not marked");
      }),
    ),
  );

  /** A server whose `PASS` is secret, with what the tests below do to its files and mounts. */
  const withSecret = Effect.fn("withSecret")(function* ({ admin, unit, directory }: Scene) {
    const files = yield* ManagedFiles;
    const host = yield* FakeHostControl;
    const commits = yield* CommitCoordinator;
    yield* (yield* Variables).edit(admin, { kind: "unit", id: unit }, [
      { op: "set", key: "PASS", kind: "secret", value: SECRET },
    ]);
    const text = (relPath: string) =>
      Effect.map(host.entry(`${directory}/${relPath}`), (entry) =>
        entry?.type === "file" ? decoder.decode(entry.content) : "<none>",
      );
    /** A change to the unit's files or mounts, committed as the real one does. */
    const change = (
      edit: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError.SqlError>,
    ) =>
      run(
        commits,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const before = yield* placesOf(unit);
          yield* edit(sql);
          yield* recordRedactions(unit, before);
        }),
      );
    const mountAt = (target: string) =>
      change((sql) => sql`UPDATE mount SET target = ${target} WHERE unit_id = ${unit}`);
    const secretFile = (target: string) =>
      files.create(admin, unit, { target, content: "p={{PASS}}", templated: true });
    const redacting = Effect.suspend(() =>
      Effect.forkDetach(LockOrder.detached(Effect.orDie(files.redactDropped(unit, null)))),
    );
    return { files, host, text, change, mountAt, secretFile, redacting };
  });

  it.effect("redacts a secret whose path another file of the server takes over in a move", () =>
    onNode((scene: Scene) =>
      Effect.gen(function* () {
        const { files, text, mountAt, secretFile } = yield* withSecret(scene);
        yield* secretFile("/data/x.conf");
        const plain = yield* files.create(scene.admin, scene.unit, {
          target: "/srv/x.conf",
          content: "plain",
        });
        yield* files.writeIntoVolumes(scene.unit, INPUTS);
        yield* mountAt("/srv");
        yield* files.redactDropped(scene.unit, null);
        yield* files.delete(scene.admin, scene.unit, plain.id);
        yield* files.redactDropped(scene.unit, null);
        const left = yield* text("x.conf");
        assert.notInclude(left, SECRET);
      }),
    ),
  );

  it.effect("leaves a person's file alone where a file moves after its path was taken over", () =>
    onNode((scene: Scene) =>
      Effect.gen(function* () {
        const { files, host, mountAt, secretFile, text } = yield* withSecret(scene);
        yield* mountAt("/data/x");
        const moved = yield* secretFile("/data/x/x.conf");
        yield* files.create(scene.admin, scene.unit, {
          target: "/data/x/y/x.conf",
          content: "plain",
        });
        yield* files.writeIntoVolumes(scene.unit, INPUTS);
        yield* mountAt("/data/x/y");
        yield* files.writeIntoVolumes(scene.unit, INPUTS);
        yield* host.addDirectory(`${scene.directory}/x`);
        yield* host.addFile(`${scene.directory}/x/x.conf`, encoder.encode("mine"));
        yield* mountAt("/data");
        yield* files.delete(scene.admin, scene.unit, moved.id);
        yield* files.redactDropped(scene.unit, null);
        const left = yield* text("x/x.conf");
        assert.strictEqual(left, "mine");
      }),
    ),
  );

  it.effect.each(["writeFileAt", "invalidateDiskUsageCache"] as const)(
    "keeps a render whose path was dropped and managed again meanwhile (%s)",
    (during) =>
      onNode((scene: Scene) =>
        Effect.gen(function* () {
          const { files, host, text, change, secretFile, redacting } = yield* withSecret(scene);
          yield* secretFile("/data/x.conf");
          const readOnly = (on: number) =>
            change((sql) => sql`UPDATE mount SET read_only = ${on} WHERE unit_id = ${scene.unit}`);
          let redaction: Fiber.Fiber<void> | undefined;
          yield* host.interceptOnce(
            during,
            during === "writeFileAt" ? `${scene.directory}/x.conf` : scene.directory,
            Effect.gen(function* () {
              yield* readOnly(1);
              redaction = yield* redacting;
              yield* Effect.repeat(Effect.yieldNow, { times: 50 });
              yield* readOnly(0);
            }),
          );
          yield* files.writeIntoVolumes(scene.unit, INPUTS);
          if (redaction !== undefined) yield* Fiber.join(redaction);
          const kept = yield* text("x.conf");
          assert.strictEqual(kept, `p=${SECRET}`);
        }),
      ),
  );

  it.effect("redacts a dropped file once, though two passes were asked for it", () =>
    onNode((scene: Scene) =>
      Effect.gen(function* () {
        const { files, host, text, change, secretFile, redacting } = yield* withSecret(scene);
        yield* secretFile("/data/a.conf");
        yield* secretFile("/data/b.conf");
        yield* files.writeIntoVolumes(scene.unit, INPUTS);
        yield* change((sql) => sql`DELETE FROM managed_file`);
        const [at, held] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        yield* host.interceptOnce(
          "writeFileAt",
          `${scene.directory}/a.conf`,
          Effect.andThen(Deferred.succeed(at, undefined), Deferred.await(held)),
        );
        const first = yield* redacting;
        yield* Deferred.await(at);
        const second = yield* redacting;
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(first);
        const redacted = yield* text("b.conf");
        assert.notInclude(redacted, SECRET);
        // Nothing is owed at the path any more: what a person saves there is theirs.
        yield* host.addFile(`${scene.directory}/b.conf`, encoder.encode("mine"));
        yield* Fiber.join(second);
        const saved = yield* text("b.conf");
        assert.strictEqual(saved, "mine");
      }),
    ),
  );
});
