import { Ids } from "@alloco/contract";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as PathAccess from "./files/PathAccess.ts";
import { writable, notRoot, notReserved, refused } from "./files/PathAccess.ts";
import { volumeModeOf } from "./ManagedFileModes.ts";
import type { ManagedFileRenders } from "./ManagedFileRenders.ts";
import type { ManagedFile } from "./ManagedFileRows.ts";
import type { ManagedFiles } from "./ManagedFiles.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const MarkRow = Schema.Struct({ rendered_secret: Schema.Literals([0, 1]) });

const RedactionIdRow = Schema.Struct({ id: Schema.Int });

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

type Shape = ManagedFiles["Service"];

interface ManagedFileLandingDependencies {
  readonly filesOf: ManagedFileRenders["filesOf"];
  readonly renderAll: ManagedFileRenders["renderAll"];
}

export const makeManagedFileLanding = Effect.fnUntraced(function* ({
  filesOf,
  renderAll,
}: ManagedFileLandingDependencies) {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const host = yield* Host;
  const writes = yield* VolumeWrites;

  const access = yield* PathAccess.make();

  // Crash-recovery invariant: mark `rendered_secret` before writing and clear only after verifying.
  // If the node stops between marking and writing, the mark stays so a later drop still redacts the path.
  const landInVolume = Effect.fn("ManagedFiles.landInVolume")(function* (
    unit: Ids.UnitId,
    file: ManagedFile,
    content: Uint8Array,
    containsSecret: boolean,
  ) {
    const located = yield* PathAccess.resolve(unit, file.target).pipe(
      Effect.flatMap(writable),
      Effect.flatMap(notRoot),
      Effect.flatMap(notReserved),
      readDb.read,
    );
    const { directory, relPath, volume } = located;
    const shared = volume.shareGroupGid !== null;
    const ids = access.hostOwnerOf(located);
    const parent = Arr.join(Arr.dropRight(Str.split(relPath, "/"), 1), "/");
    /** In the caller's transaction: the file's mark while it still lands here, writable; else null. */
    const markHere = Effect.gen(function* () {
      const sql = yield* ReadSql;
      const [row] = yield* sql`
        SELECT rendered_secret FROM managed_file WHERE id = ${file.id}
      `.pipe(Rows.all(MarkRow));
      if (row === undefined) return null;
      const now = yield* PathAccess.resolve(unit, file.target).pipe(
        Effect.catchTags({ FilesPathRefused: () => Effect.succeed(null) }),
      );
      const here =
        now !== null && !now.readOnly && now.volume.id === volume.id && now.relPath === relPath;
      return here ? row.rendered_secret === 1 : null;
    });
    /**
     * Right before the write: whether the file still lands here, whatever its revision. A secret
     * render is marked, so a node stopped mid-write still redacts the file once it is dropped.
     * Notes the redactions already pending at the path, for `unmark`.
     */
    const mark = commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const marked = yield* markHere;
        if (marked === null) return { result: null };
        const pending = yield* sql`
          SELECT id FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
        `.pipe(Rows.all(RedactionIdRow));
        const raised = containsSecret && !marked;
        if (raised) yield* sql`UPDATE managed_file SET rendered_secret = 1 WHERE id = ${file.id}`;
        return { result: { raised, pending: Arr.map(pending, (row) => row.id) } };
      }),
    );
    /**
     * After the write: this render lies there now, so the mark says whether it holds a secret, and
     * older redactions at the path are done. Only while the file still lands here: a drop or move
     * meanwhile recorded a redaction for this very render.
     */
    const finish = commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        if ((yield* markHere) === null) return { result: undefined };
        yield* sql`
          UPDATE managed_file SET rendered_secret = ${containsSecret ? 1 : 0} WHERE id = ${file.id}
        `;
        yield* sql`
          DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
        `;
        return { result: undefined };
      }),
    );
    /**
     * A write that failed after `mark` raised it: reads the path back. Holding this render, it
     * landed after all. Holding anything else (no file, another size, a folder or a link), the mark
     * is lowered again, and so are redactions recorded meanwhile because of it, so dropping the
     * file leaves that content alone. When the host cannot tell, the mark stays.
     */
    const unmark = Effect.fn("ManagedFiles.unmark")(
      function* (pending: ReadonlyArray<number>) {
        const there = yield* host.readFile(directory, relPath, { maxBytes: content.length }).pipe(
          Effect.map(Option.map((read) => read.content)),
          Effect.catchTags({
            FileUnreadable: () => Effect.succeedNone,
            SymlinkRefused: () => Effect.succeedNone,
          }),
        );
        if (Option.isSome(there) && sameBytes(there.value, content)) return;
        yield* commits.commit(
          Effect.gen(function* () {
            const sql = yield* WriteSql;
            yield* sql`UPDATE managed_file SET rendered_secret = 0 WHERE id = ${file.id}`;
            yield* sql`
              DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
                AND id NOT IN ${sql.in(pending)}
            `;
            return { result: undefined };
          }),
        );
      },
      (effect) => Effect.ignore(effect),
    );
    if (parent !== "") {
      yield* host.ensureNestedDir(directory, parent, access.directoryOwnerOf(located)).pipe(
        Effect.catchIf(
          (error) => error._tag === "HostFsError" && error.detail === "not a directory",
          () => refused(file.target, "a parent path is a file, not a folder. Choose another path."),
        ),
      );
    }
    yield* writes.serialize(
      volume.id,
      Effect.gen(function* () {
        const replaced = yield* host.statPath(directory, relPath);
        if (Option.isSome(replaced) && replaced.value.type !== "file") {
          return yield* refused(file.target, `a ${replaced.value.type} is in the way`);
        }
        const bytes = Option.match(replaced, { onNone: () => 0, onSome: (info) => info.size });
        yield* access.checkRoom(volume, content.length, bytes, Option.isSome(replaced) ? 0 : 1);
        yield* access.capped(
          volume,
          content.length,
          Effect.gen(function* () {
            const claim = yield* mark;
            if (claim === null) return;
            yield* host
              .writeFileAt(directory, relPath, content, {
                ...ids,
                mode: volumeModeOf(file.executable, containsSecret, shared),
              })
              .pipe(Effect.tapError(() => (claim.raised ? unmark(claim.pending) : Effect.void)));
            yield* host.invalidateDiskUsageCache(directory);
            yield* finish;
          }).pipe(Effect.uninterruptible),
        );
      }),
    );
  });

  const writeIntoVolumes: Shape["writeIntoVolumes"] = Effect.fn("ManagedFiles.writeIntoVolumes")(
    function* (unit, inputs) {
      const files = yield* filesOf(unit, true);
      if (files.length === 0) return;
      const rendered = yield* renderAll(unit, files, inputs);
      for (const { file, content, containsSecret } of rendered) {
        yield* landInVolume(unit, file, content, containsSecret).pipe(
          Effect.catchTags({
            SymlinkRefused: () => refused(file.target, "it passes through a symbolic link"),
          }),
        );
      }
    },
  );

  return { writeIntoVolumes };
});
