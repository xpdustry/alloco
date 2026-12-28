import { FileMode, Ids } from "@alloco/contract";
import type { Mount } from "@alloco/runtime/engine/EngineTypes.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import {
  type ContainerGid,
  type ContainerUid,
  HOST_ROOT_GID,
  HOST_ROOT_UID,
  diskGid,
  diskUid,
} from "@alloco/runtime/host/Ownership.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import * as UnitConfig from "#catalog/UnitConfig.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as PathAccess from "./files/PathAccess.ts";
import { notReserved, notRoot, refused, writable } from "./files/PathAccess.ts";
import { placesIn } from "./ManagedFilePlacement.ts";
import { type ManagedFile, selectFiles } from "./ManagedFileRows.ts";
import { claim, Protection, type Writing } from "./RenderProtection.ts";
import * as Templates from "./Templates.ts";
import * as TemplateSources from "./TemplateSources.ts";
import type { TemplateInputs } from "./TemplateSources.ts";
import { isBelow } from "./VolumePaths.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const encoder = new TextEncoder();
const ROOT_ONLY_DIR = FileMode.of({ owner: { r: true, w: true, x: true } });

/** A plain rendering: owned by root, readable by anyone in the container. */
const PLAIN = FileMode.of({ owner: { r: true, w: true }, group: { r: true }, other: { r: true } });
const PLAIN_EXECUTABLE = FileMode.of({
  owner: { r: true, w: true, x: true },
  group: { r: true, x: true },
  other: { r: true, x: true },
});
/** A rendering that contains a secret: readable only by the unit's user, and read-only. */
const SECRET = FileMode.of({ owner: { r: true } });
const SECRET_EXECUTABLE = FileMode.of({ owner: { r: true, x: true } });
/** In a shared volume, the share group can also read a secret, since its servers run in that group. */
const SHARED_SECRET = FileMode.of({ owner: { r: true }, group: { r: true } });
const SHARED_SECRET_EXECUTABLE = FileMode.of({
  owner: { r: true, x: true },
  group: { r: true, x: true },
});

const modeOf = (executable: boolean, containsSecret: boolean): FileMode.FileMode => {
  if (containsSecret) return executable ? SECRET_EXECUTABLE : SECRET;
  return executable ? PLAIN_EXECUTABLE : PLAIN;
};

const volumeModeOf = (executable: boolean, containsSecret: boolean, shared: boolean) => {
  if (!shared) return modeOf(executable, containsSecret);
  if (containsSecret) return executable ? SHARED_SECRET_EXECUTABLE : SHARED_SECRET;
  return FileMode.withGroupWrite(modeOf(executable, false));
};

const MountTargetRow = Schema.Struct({ target: Schema.String });
const MarkRow = Schema.Struct({ rendered_secret: Schema.Literals([0, 1]) });
const RedactionIdRow = Schema.Struct({ id: Schema.Int });
const RedactionRow = Schema.Struct({
  id: Schema.Int,
  volume_id: Ids.VolumeId,
  rel_path: Schema.String,
  redacted_content: Schema.String,
  directory: Schema.NullOr(Schema.String),
  held_by: Schema.NullOr(Ids.OperationId),
});

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/** The user the unit's container runs as. */
interface UnitUser {
  readonly uid: ContainerUid;
  readonly gid: ContainerGid;
}

interface Materialized {
  readonly fileId: Ids.ManagedFileId;
  readonly mount: Extract<Mount, { readonly type: "file" }>;
  readonly containsSecret: boolean;
}

/** Units (including deleted ones) with pending redactions for `redactDropped`. */
export const unitsWithDueRedactions = ReadSql.use((sql) =>
  sql`SELECT DISTINCT unit_id FROM file_redaction ORDER BY unit_id`.pipe(
    Rows.all(Schema.Struct({ unit_id: Ids.UnitId })),
    Effect.map(Arr.map((row) => row.unit_id)),
  ),
);

const mountTargetsOf = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT m.target FROM mount m JOIN volume v ON v.id = m.volume_id AND v.deleted_at IS NULL
      WHERE m.unit_id = ${unit}
    `.pipe(Rows.all(MountTargetRow)),
  );

const dueRedactions = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT r.id, r.volume_id, r.rel_path, r.redacted_content, a.directory,
        l.operation_id AS held_by
      FROM file_redaction r
      LEFT JOIN volume v ON v.id = r.volume_id AND v.deleted_at IS NULL
      LEFT JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      LEFT JOIN operation_lock l ON l.resource_key = 'vol:' || r.volume_id
      WHERE r.unit_id = ${unit}
      ORDER BY r.id
    `.pipe(Rows.all(RedactionRow)),
  );

export const makeManagedFileRuntime = Effect.fnUntraced(function* (managedDir: string) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const writes = yield* VolumeWrites;
  const sources = yield* TemplateSources.make;
  const access = yield* PathAccess.make();

  const rootOnly = { uid: HOST_ROOT_UID, gid: HOST_ROOT_GID, mode: ROOT_ONLY_DIR };
  const programs = yield* host
    .ensureVolumeDir(managedDir, rootOnly)
    .pipe(Effect.andThen(host.allowPrograms(managedDir)), Effect.result);
  if (Result.isFailure(programs)) {
    yield* Effect.logWarning("programs cannot run from managed files", programs.failure);
  }

  const unitDir = (unit: Ids.UnitId) => `${managedDir}/${unit}`;
  const sourceOf = (file: ManagedFile) => `${unitDir(file.unitId)}/${file.id}`;
  /** A container from an older installation can still bind the previous managed directory. */
  const ownsSource = (unit: Ids.UnitId, source: string) =>
    Str.startsWith(`${unitDir(unit)}/`)(source);

  const filesOf = Effect.fn("ManagedFiles.filesOf")(function* (
    unit: Ids.UnitId,
    inVolume: boolean,
  ) {
    const [files, mounts] = yield* readDb.read(
      Effect.all([selectFiles(unit), mountTargetsOf(unit)], { concurrency: 1 }),
    );
    return Arr.filter(
      files,
      (file) =>
        Arr.some(mounts, ({ target }) => file.target === target || isBelow(file.target, target)) ===
        inVolume,
    );
  });

  const renderAll = Effect.fn("ManagedFiles.renderAll")(function* (
    unit: Ids.UnitId,
    files: ReadonlyArray<ManagedFile>,
    inputs: TemplateInputs,
  ) {
    if (files.length === 0) return [];
    const reveal = Arr.some(files, (file) => Templates.fillsValues(file.content));
    const templates = yield* sources.load(unit, inputs, reveal);
    return yield* Effect.forEach(
      files,
      Effect.fnUntraced(function* (file) {
        const rendered = yield* Effect.fromResult(Templates.renderForHost(file.content, templates));
        const content = encoder.encode(Redacted.value(rendered.content));
        return { file, content, containsSecret: rendered.containsSecret };
      }),
      { concurrency: 1 },
    );
  });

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
    const mark = commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const marked = yield* markHere;
        const state = claim(marked, containsSecret);
        if (state._tag !== "writing" && state._tag !== "raised") return { result: null };
        let pending: ReadonlyArray<number> = [];
        if (state._tag === "raised") {
          const rows = yield* sql`
            SELECT id FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
          `.pipe(Rows.all(RedactionIdRow));
          pending = Arr.map(rows, (row) => row.id);
          yield* sql`UPDATE managed_file SET rendered_secret = 1 WHERE id = ${file.id}`;
        }
        return { result: { state, pending } };
      }),
    );
    const finish = (state: Writing) =>
      commits.commit(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          const result = Protection.transition(state, {
            _tag: "Written",
            here: (yield* markHere) !== null,
          });
          if (result._tag !== "commit") return { result: undefined };
          yield* sql`
            UPDATE managed_file SET rendered_secret = ${containsSecret ? 1 : 0} WHERE id = ${file.id}
          `;
          yield* sql`
            DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
          `;
          return { result: undefined };
        }),
      );
    const unmark = Effect.fn("ManagedFiles.unmark")(
      function* (state: Writing, pending: ReadonlyArray<number>) {
        const failed = Protection.transition(state, { _tag: "Failed" });
        if (failed._tag !== "compare") return;
        const there = yield* host.readFile(directory, relPath, { maxBytes: content.length }).pipe(
          Effect.map(Option.map((read) => read.content)),
          Effect.catchTags({
            FileUnreadable: () => Effect.succeedNone,
            SymlinkRefused: () => Effect.succeedNone,
          }),
        );
        const same = Option.isSome(there) && sameBytes(there.value, content);
        if (Protection.transition(failed, { _tag: "Compared", same })._tag !== "revert") return;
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
            const attempt = yield* mark;
            if (attempt === null) return;
            yield* host
              .writeFileAt(directory, relPath, content, {
                ...ids,
                mode: volumeModeOf(file.executable, containsSecret, shared),
              })
              .pipe(Effect.tapError(() => unmark(attempt.state, attempt.pending)));
            yield* host.invalidateDiskUsageCache(directory);
            yield* finish(attempt.state);
          }).pipe(Effect.uninterruptible),
        );
      }),
    );
  });

  /**
   * Before a start, under the volumes' start locks: renders every file inside a mounted volume and
   * writes it there as the volume's owner. The start fails before anything runs if a target is a
   * symlink, passes through one, is a directory, is the mount point itself, is on a read-only
   * mount, or does not fit in the volume.
   */
  const writeIntoVolumes = Effect.fn("ManagedFiles.writeIntoVolumes")(function* (
    unit: Ids.UnitId,
    inputs: TemplateInputs,
  ) {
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
  });

  /**
   * After the unit's container is replaced: removes every host source except `bound` (the
   * sources the new container binds). It does not use the unit's current files, because a file
   * deleted after the new container was built is still bound by it; that source is removed with
   * the next replacement or with the unit.
   */
  const pruneSources = Effect.fn("ManagedFiles.pruneSources")(function* (
    unit: Ids.UnitId,
    bound: ReadonlyArray<string>,
  ) {
    const own = `${unitDir(unit)}/`;
    const kept = new Set<string>(
      Arr.filterMap(bound, (source) =>
        Str.startsWith(own)(source) ? Result.succeed(source.slice(own.length)) : Result.failVoid,
      ),
    );
    const listed = yield* host.listDir(managedDir, unit, { limit: Number.MAX_SAFE_INTEGER });
    if (listed._tag !== "listed") return;
    for (const entry of listed.entries) {
      if (!kept.has(entry.name)) yield* host.removePath(managedDir, `${unit}/${entry.name}`);
    }
  });

  /** After the unit has no containers left: removes all its host sources and their directory. */
  const removeSources = (unit: Ids.UnitId) => Effect.asVoid(host.removeTreeAt(managedDir, unit));

  const hasContainer = (unit: Ids.UnitId) =>
    readDb
      .read(
        ReadSql.use((sql) =>
          sql`
            SELECT count(*) AS count FROM unit
            WHERE id = ${unit} AND deleted_at IS NULL AND applied_container_id IS NOT NULL
          `.pipe(Rows.count),
        ),
      )
      .pipe(Effect.map((count) => count > 0));

  /**
   * Before a start, for files outside every mounted volume: renders and atomically writes each
   * source file (`0400`, or `0500` if executable, owned by the unit's uid when it contains a
   * secret) and returns the read-only bind mounts for the container. Refuses
   * (`unit_not_startable`) to write a rendered secret unless `managedDir` is in memory.
   */
  const materialize = Effect.fn("ManagedFiles.materialize")(function* (
    unit: Ids.UnitId,
    inputs: TemplateInputs,
    user: UnitUser,
  ) {
    const files = yield* filesOf(unit, false);
    if (files.length === 0) return [];
    const rendered = yield* renderAll(unit, files, inputs);
    yield* host.ensureVolumeDir(managedDir, rootOnly);
    const secret = Arr.findFirst(rendered, (each) => each.containsSecret);
    if (Option.isSome(secret) && !(yield* host.inMemory(managedDir))) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: `${secret.value.file.target} holds a secret, and this node keeps managed files on a disk at ${managedDir}. Mount the managed directory on tmpfs.`,
      });
    }
    const program = Arr.findFirst(files, (file) => file.executable);
    if (Option.isSome(program) && Result.isFailure(programs)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: `${program.value.target} is executable, and this node cannot run programs from ${managedDir}: ${programs.failure.message}. Fix that, then restart alloco.`,
      });
    }
    yield* host.ensureVolumeDir(unitDir(unit), rootOnly);
    return yield* Effect.forEach(
      rendered,
      Effect.fnUntraced(function* ({ file, content, containsSecret }) {
        const mode = modeOf(file.executable, containsSecret);
        const write = containsSecret
          ? { mode, uid: diskUid(user.uid), gid: diskGid(user.gid) }
          : { mode, uid: HOST_ROOT_UID, gid: HOST_ROOT_GID };
        yield* host.writeFileAt(managedDir, `${unit}/${file.id}`, content, write);
        const source = sourceOf(file);
        const materialized: Materialized = {
          fileId: file.id,
          mount: { type: "file", source, target: file.target },
          containsSecret,
        };
        return materialized;
      }),
      { concurrency: 1 },
    );
  });

  /**
   * Checks that every bind source exists before a start (a missing one fails in `runc`). With
   * `mounted`, checks the sources the container was created with; otherwise checks every current
   * file, because files added since the container was created are not bound yet.
   */
  const verifySources = Effect.fn("ManagedFiles.verifySources")(function* (
    unit: Ids.UnitId,
    mounted?: ReadonlyArray<string>,
  ) {
    const own = `${unitDir(unit)}/`;
    for (const source of mounted ?? []) {
      if (!ownsSource(unit, source)) return yield* NotFound.make({ resource: source });
    }
    const names =
      mounted === undefined
        ? yield* readDb.read(
            Effect.map(
              selectFiles(unit),
              Arr.map((file): string => file.id),
            ),
          )
        : Arr.map(mounted, (source) => source.slice(own.length));
    for (const name of names) {
      const found = yield* host.statPath(managedDir, `${unit}/${name}`);
      if (Option.isNone(found) || found.value.type !== "file") {
        return yield* NotFound.make({ resource: `${own}${name}` });
      }
    }
  });

  const redact = Effect.fn("ManagedFiles.redact")(function* (
    directory: string,
    relPath: string,
    redacted: string,
  ) {
    const untouched = () => Effect.succeed(false);
    const found = yield* host.statPath(directory, relPath).pipe(
      Effect.catchTags({ SymlinkRefused: () => Effect.succeedNone }),
      Effect.catchIf(
        (error) => error._tag === "HostFsError" && error.detail === "not a directory",
        () => Effect.succeedNone,
      ),
    );
    if (Option.isNone(found) || found.value.type !== "file") return false;
    const { uid, gid, mode } = found.value;
    const written = yield* host
      .writeFileAt(directory, relPath, encoder.encode(redacted), { uid, gid, mode })
      .pipe(
        Effect.as(true),
        Effect.catchTags({ SymlinkRefused: untouched }),
        Effect.catchIf(
          (error) => error._tag === "HostFsError" && error.detail === "not a directory",
          untouched,
        ),
      );
    if (written) yield* host.invalidateDiskUsageCache(directory);
    return written;
  });

  const forget = (unit: Ids.UnitId, row: typeof RedactionRow.Type, redacted: boolean) =>
    commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* sql`
          DELETE FROM file_redaction
          WHERE unit_id = ${unit} AND volume_id = ${row.volume_id} AND rel_path = ${row.rel_path}
        `;
        if (redacted) yield* UnitConfig.recordRedacted(unit, row.volume_id, row.rel_path);
        return { result: undefined };
      }),
    );

  const redactDropped = Effect.fn("ManagedFiles.redactDropped")(function* (
    unit: Ids.UnitId,
    operationId: Ids.OperationId | null,
  ) {
    const due = yield* readDb.read(dueRedactions(unit));
    let failed: HostFsError | undefined;
    for (const row of due) {
      const { directory } = row;
      if (directory === null) {
        yield* forget(unit, row, false);
        continue;
      }
      const task = Effect.gen(function* () {
        const [waiting, managed] = yield* readDb.read(
          Effect.all([dueRedactions(unit), placesIn(row.volume_id)], { concurrency: 1 }),
        );
        const now = Arr.findFirst(
          waiting,
          (each) => each.volume_id === row.volume_id && each.rel_path === row.rel_path,
        );
        if (Option.isNone(now)) return;
        if (Arr.some(managed, (place) => place.relPath === row.rel_path)) return;
        const { value: due } = now;
        const redacted = yield* redact(directory, due.rel_path, due.redacted_content);
        yield* forget(unit, due, redacted);
      }).pipe(Effect.uninterruptible);
      const pass =
        row.held_by !== null && row.held_by === operationId
          ? writes.exclusive(row.volume_id, writes.serialize(row.volume_id, task))
          : writes
              .direct(row.volume_id, task, { serial: true })
              .pipe(Effect.catchTags({ OperationBusy: () => Effect.void }));
      yield* pass.pipe(
        Effect.catchTags({
          HostFsError: (error) =>
            Effect.sync(() => {
              failed ??= error;
            }),
        }),
      );
    }
    if (!(yield* hasContainer(unit))) {
      const kept = yield* readDb.read(selectFiles(unit));
      yield* pruneSources(
        unit,
        Arr.map(kept, (file) => sourceOf(file)),
      );
    }
    if (failed !== undefined) return yield* failed;
  });

  return {
    sources,
    writeIntoVolumes,
    pruneSources,
    materialize,
    ownsSource,
    verifySources,
    removeSources,
    redactDropped,
  };
});
