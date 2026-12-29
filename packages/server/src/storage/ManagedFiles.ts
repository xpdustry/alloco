/**
 * Files alloco renders from templates before each start: into a volume when the target is in one,
 * otherwise into `managedDir`, from where the container binds them read-only.
 */
import { Access, FileMode, Ids, Runtime } from "@alloco/contract";
import type { Mount } from "@alloco/runtime/engine/EngineTypes.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import {
  type ContainerGid,
  type ContainerUid,
  diskGid,
  diskUid,
  HOST_ROOT_GID,
  HOST_ROOT_UID,
} from "@alloco/runtime/host/Ownership.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { Authorizer, type Viewer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as Builtins from "#catalog/BuiltinVariables.ts";
import * as Environment from "#catalog/Environment.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { desiredRecipe, optionalVariables, unsealedSecret } from "#recipes/RecipeRevisions.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as PathAccess from "./files/PathAccess.ts";
import { mutateInTx, placesIn, placesOf, refuseSharedPlaces } from "./ManagedFilePlacement.ts";
import * as Templates from "./Templates.ts";
import {
  type ConfigNeed,
  projectNeeds,
  readUnitConfig,
  unitChanged,
  runUnitConfig,
} from "./UnitConfigAccess.ts";
import { ownershipIn } from "./VolumeOwnership.ts";
import { isBelow, isNormalizedTarget } from "./VolumePaths.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

/** In memory, as `/run` is on the host. */
export const DEFAULT_MANAGED_DIR = "/run/alloco-managed";

const ROOT_ONLY = {
  uid: HOST_ROOT_UID,
  gid: HOST_ROOT_GID,
  mode: FileMode.of({ owner: { r: true, w: true, x: true } }),
};

/** A secret is for the unit's user, or a shared volume's group, and nobody writes to it. */
const modeOf = (x: boolean, secret: boolean, shared: boolean) => {
  if (secret) return FileMode.of({ owner: { r: true, x }, group: { r: shared, x: shared && x } });
  const readable = { r: true, x };
  return FileMode.of({
    owner: { ...readable, w: true },
    group: { ...readable, w: shared },
    other: readable,
  });
};

/** Files above 1 MiB show as large in the panel. */
const FileRow = Schema.Struct({
  ...Runtime.ManagedFile.fields,
  executable: Schema.BooleanFromBit,
  large: Schema.BooleanFromBit,
  createdAt: Schema.DateTimeUtcFromMillis,
});

const selectFiles = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT id, unit_id AS "unitId", target, executable, content, octet_length(content) AS bytes,
        octet_length(content) > 1048576 AS large, revision, created_at AS "createdAt"
      FROM managed_file WHERE unit_id = ${unit} AND kind = 'text' ORDER BY target
    `.pipe(Rows.all(FileRow)),
  );

const fetchFile = Effect.fnUntraced(function* (
  unit: Ids.UnitId,
  id: Ids.ManagedFileId,
  revision?: number,
) {
  const files = yield* selectFiles(unit);
  const file = files.find((each) => each.id === id);
  if (file === undefined) return yield* NotFound.make({ resource: id });
  if (revision !== undefined && revision !== file.revision) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `${file.target}: The file changed (revision ${file.revision}, requested ${revision}). Reload and retry.`,
    });
  }
  return file;
});

const refuseTakenTarget = Effect.fnUntraced(function* (unit: Ids.UnitId, target: string) {
  const refuse = (reason: string) =>
    Conflict.make({ code: "managed_file_conflict", detail: `${target}: ${reason}` });
  if (!isNormalizedTarget(target)) return yield* refuse("Use an absolute, normalized file path.");
  const files = yield* selectFiles(unit);
  if (files.some((file) => file.target === target)) {
    return yield* refuse("Another managed file has this target.");
  }
  const sql = yield* ReadSql;
  const patches = yield* sql`
    SELECT count(*) AS count FROM key_patch WHERE unit_id = ${unit} AND target = ${target}
  `.pipe(Rows.count);
  if (patches > 0) return yield* refuse("Managed keys already patch this file.");
});

/**
 * Saving a template that names a secret takes the right to read it, as the file hands it over. This
 * includes a project's secret that a variable of the server covers for now. A person who may not
 * read the settings is not told which names are secret.
 */
const needsOf = Effect.fn("ManagedFiles.needsOf")(function* (
  viewer: Viewer,
  unit: Ids.UnitId,
  content = "",
) {
  const names = Result.getOrElse(Templates.namesOf(content), (): ReadonlyArray<string> => []);
  if (names.length === 0) return [];
  const { own, project } = yield* Environment.read(unit);
  const projects = yield* projectNeeds(unit, project, names);
  const targets = { scope: Access.unitScope(unit) };
  const reads = yield* viewer.decide({ action: "config.read", targets });
  const secrets = Environment.secretsOf([...own, ...project]);
  const reveals: ConfigNeed = { action: "secret.reveal", targets };
  return reads.status === "allow" && secrets.some(({ key }) => names.includes(key))
    ? [reveals, ...projects]
    : projects;
});

/** The unit's variables, without the project's names if `viewer` may not read its settings. */
const visibleEnvironment = Effect.fn("ManagedFiles.visibleEnvironment")(function* (
  viewer: Viewer,
  unit: Ids.UnitId,
) {
  const environment = yield* Environment.read(unit);
  const names = Arr.map(environment.project, ({ key }) => key);
  const [need] = yield* projectNeeds(unit, environment.project, names);
  if (need === undefined) return { environment, hidden: undefined };
  const reads = yield* viewer.decide({ action: "config.read", targets: need.targets });
  if (reads.status === "allow") {
    return { environment, hidden: undefined };
  }
  return { environment: { own: environment.own, project: [] }, hidden: new Set(names) };
});

const DueRow = Schema.Struct({
  volumeId: Ids.VolumeId,
  relPath: Schema.String,
  content: Schema.String,
  directory: Schema.NullOr(Schema.String),
  heldBy: Schema.NullOr(Ids.OperationId),
});

const dueRedactions = (unit: Ids.UnitId) =>
  ReadSql.use((sql) =>
    sql`
      SELECT r.volume_id AS "volumeId", r.rel_path AS "relPath", r.redacted_content AS content,
        a.directory, l.operation_id AS "heldBy"
      FROM file_redaction r
      LEFT JOIN volume v ON v.id = r.volume_id AND v.deleted_at IS NULL
      LEFT JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      LEFT JOIN operation_lock l ON l.resource_key = 'vol:' || r.volume_id
      WHERE r.unit_id = ${unit} ORDER BY r.id
    `.pipe(Rows.all(DueRow)),
  );

const encoder = new TextEncoder();

export interface Options {
  readonly managedDir?: string;
}

const make = Effect.fn("ManagedFiles.make")(function* ({
  managedDir = DEFAULT_MANAGED_DIR,
}: Options) {
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const host = yield* Host;
  const writes = yield* VolumeWrites;
  const access = yield* PathAccess.make;
  const secrets = yield* Secrets;

  // Now, as a file written while the directory is replaced would be lost.
  const programs = yield* host
    .ensureVolumeDir(managedDir, ROOT_ONLY)
    .pipe(Effect.andThen(host.allowPrograms(managedDir)), Effect.result);
  if (Result.isFailure(programs)) {
    yield* Effect.logWarning("programs cannot run from managed files", programs.failure);
  }

  const load = (unit: Ids.UnitId, inputs: Templates.TemplateInputs, reveal: boolean) =>
    Templates.load(unit, inputs, reveal).pipe(
      Effect.provideService(ReadDb, readDb),
      Effect.provideService(Secrets, secrets),
    );

  const list = (principal: Principal, unit: Ids.UnitId) =>
    readUnitConfig(authorizer, principal, unit, selectFiles(unit));

  /** Renders `content` as the next start would, with secrets masked. */
  const preview = Effect.fn("ManagedFiles.preview")(function* (
    principal: Principal,
    unit: Ids.UnitId,
    content: string,
  ) {
    const { value: seen } = yield* authorizer.read(
      principal,
      Effect.fnUntraced(function* (viewer) {
        yield* viewer.require("config.read", { scope: Access.unitScope(unit) });
        yield* Effect.fromResult(Templates.checkTemplate(content));
        const names = yield* Effect.fromResult(Templates.namesOf(content));
        const { environment, hidden } = yield* visibleEnvironment(viewer, unit);
        const builtins = yield* Builtins.read(unit, "all");
        if (Option.isNone(builtins)) return yield* NotFound.make({ resource: unit });
        const recipe = yield* desiredRecipe(unit);
        const optional = Option.getOrUndefined(Option.map(recipe, optionalVariables));
        const used = Environment.effective(environment).filter(({ key }) => names.includes(key));
        const unsealed = Option.flatMap(recipe, (found) => unsealedSecret(found, used));
        if (Option.isSome(unsealed)) {
          return yield* Conflict.make({
            code: "unit_not_startable",
            detail: `Set ${unsealed.value.key} as a secret before using it in a file.`,
          });
        }
        return { inputs: { builtins: builtins.value, environment, optional }, hidden };
      }),
    );
    const templates = yield* load(unit, seen.inputs, false).pipe(
      Effect.catchTags({ SecretNotFound: Effect.die, SecretDecryptError: Effect.die }),
    );
    return yield* Effect.fromResult(
      Templates.preview(content, { ...templates, hidden: seen.hidden }),
    );
  });

  const create = (principal: Principal, id: Ids.UnitId, input: Runtime.ManagedFileCreate) =>
    runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("ManagedFiles.create")(function* (unit) {
        const sql = yield* WriteSql;
        yield* Effect.fromResult(Templates.checkTemplate(input.content));
        yield* refuseTakenTarget(unit, input.target);
        const file = yield* Ids.make("mfl");
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          INSERT INTO managed_file
            (id, unit_id, target, kind, executable, content, created_at, updated_at)
          VALUES (${file}, ${unit}, ${input.target}, 'text', ${input.executable === true ? 1 : 0},
            ${input.content}, ${now}, ${now})
        `;
        yield* refuseSharedPlaces(unit);
        return { result: yield* fetchFile(unit, file), events: [unitChanged(unit, now)] };
      }),
      (viewer, unit) => needsOf(viewer, unit, input.content),
    );

  const update = (
    principal: Principal,
    id: Ids.UnitId,
    file: Ids.ManagedFileId,
    input: Partial<Runtime.ManagedFileUpdate>,
  ) =>
    runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("ManagedFiles.update")(function* (unit) {
        const sql = yield* WriteSql;
        const current = yield* fetchFile(unit, file, input.revision);
        const { content = current.content, executable = current.executable } = input;
        yield* Effect.fromResult(Templates.checkTemplate(content));
        const now = yield* Clock.currentTimeMillis;
        yield* sql`
          UPDATE managed_file SET content = ${content}, executable = ${executable ? 1 : 0},
            revision = revision + 1, updated_at = ${now}
          WHERE id = ${file}
        `;
        return { result: yield* fetchFile(unit, file), events: [unitChanged(unit, now)] };
      }),
      (viewer, unit) => needsOf(viewer, unit, input.content),
    );

  /** A file left in a volume stays there, without the secrets it was rendered with. */
  const remove = Effect.fn("ManagedFiles.delete")(function* (
    principal: Principal,
    id: Ids.UnitId,
    file: Ids.ManagedFileId,
    revision?: number,
  ) {
    const unit = yield* runUnitConfig(
      authorizer,
      principal,
      id,
      Effect.fn("ManagedFiles.deleteBody")(function* (unit) {
        const sql = yield* WriteSql;
        yield* fetchFile(unit, file, revision);
        yield* mutateInTx(unit, sql`DELETE FROM managed_file WHERE id = ${file}`);
        const now = yield* Clock.currentTimeMillis;
        return { result: unit, events: [unitChanged(unit, now)] };
      }),
    );
    yield* redactDropped(unit, null).pipe(
      Effect.catchTags({
        HostFsError: (error) =>
          Effect.logWarning("a dropped secret file stayed in its volume", error),
      }),
    );
  });

  const renderAll = Effect.fn("ManagedFiles.renderAll")(function* (
    unit: Ids.UnitId,
    inputs: Templates.TemplateInputs,
    where: "in volumes" | "outside volumes",
  ) {
    const [all, mounts] = yield* readDb.read(
      Effect.all(
        [
          selectFiles(unit),
          ReadSql.use((sql) =>
            sql`
              SELECT m.target FROM mount m JOIN volume v ON v.id = m.volume_id
              WHERE m.unit_id = ${unit} AND v.deleted_at IS NULL
            `.pipe(Rows.all(Schema.Struct({ target: Schema.String }))),
          ),
        ],
        { concurrency: 1 },
      ),
    );
    const isInside = (file: Runtime.ManagedFile) =>
      mounts.some(({ target }) => file.target === target || isBelow(file.target, target));
    const files = all.filter((file) => isInside(file) === (where === "in volumes"));
    if (files.length === 0) return [];
    const reveal = files.some((file) => Templates.fillsValues(file.content));
    const templates = yield* load(unit, inputs, reveal);
    return yield* Effect.forEach(
      files,
      (file) =>
        Effect.map(
          Effect.fromResult(Templates.renderForHost(file.content, templates)),
          ({ content, containsSecret }) => ({
            file,
            content: encoder.encode(Redacted.value(content)),
            containsSecret,
          }),
        ),
      { concurrency: 1 },
    );
  });

  type Render = Effect.Success<ReturnType<typeof renderAll>>[number];

  /**
   * Writes one render. `rendered_secret` is set before the write, so that a node that stops during
   * it still redacts the file once it is dropped.
   */
  const writeRender = Effect.fn("ManagedFiles.writeRender")(function* (
    located: PathAccess.Located,
    { file, content, containsSecret }: Render,
  ) {
    const { directory, relPath, volume } = located;
    /** The file's place, unless it was moved or dropped since. */
    const here = Effect.map(placesOf(file.unitId), (places) =>
      places.find(
        (place) =>
          place.fileId === file.id && place.volumeId === volume.id && place.relPath === relPath,
      ),
    );
    const marked = yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const place = yield* here;
        if (place === undefined) return { result: undefined };
        const owed = yield* sql`
          SELECT id FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
        `.pipe(Rows.all(Schema.Struct({ id: Schema.Int })));
        const raised = containsSecret && !place.renderedSecret;
        if (raised) yield* sql`UPDATE managed_file SET rendered_secret = 1 WHERE id = ${file.id}`;
        return { result: { raised, owed: Arr.map(owed, ({ id }) => id) } };
      }),
    );
    if (marked === undefined) return;
    /** A failed write that left a person's file as it was: dropping the managed file leaves it too. */
    const unmark = Effect.gen(function* () {
      if (!marked.raised) return;
      const there = yield* host.readFile(directory, relPath, { maxBytes: content.length }).pipe(
        Effect.catchTags({
          FileUnreadable: () => Effect.succeedNone,
          SymlinkRefused: () => Effect.succeedNone,
        }),
      );
      if (Option.isSome(there) && Buffer.compare(there.value.content, content) === 0) return;
      yield* commits.commit(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          yield* sql`UPDATE managed_file SET rendered_secret = 0 WHERE id = ${file.id}`;
          yield* sql`
            DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
              AND id NOT IN ${sql.in(marked.owed)}
          `;
          return { result: undefined };
        }),
      );
    });
    yield* host
      .writeFileAt(directory, relPath, content, {
        ...ownershipIn(volume, located.owner).host,
        mode: modeOf(file.executable, containsSecret, volume.shareGroupGid !== null),
      })
      .pipe(Effect.tapError(() => Effect.ignore(unmark)));
    yield* host.invalidateDiskUsageCache(directory);
    yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        if ((yield* here) !== undefined) {
          yield* sql`
            UPDATE managed_file SET rendered_secret = ${containsSecret ? 1 : 0} WHERE id = ${file.id}
          `;
          yield* sql`
            DELETE FROM file_redaction WHERE volume_id = ${volume.id} AND rel_path = ${relPath}
          `;
        }
        return { result: undefined };
      }),
    );
  }, Effect.uninterruptible);

  const land = Effect.fn("ManagedFiles.land")(function* (render: Render) {
    const { file, content } = render;
    const located = yield* PathAccess.resolve(file.unitId, file.target).pipe(
      Effect.flatMap(PathAccess.writable),
      Effect.flatMap(PathAccess.notRoot),
      Effect.flatMap(PathAccess.notReserved),
      readDb.read,
    );
    const { directory, relPath, volume } = located;
    const slash = relPath.lastIndexOf("/");
    if (slash > 0) {
      const owner = access.directoryOwnerOf(located);
      yield* host
        .ensureNestedDir(directory, relPath.slice(0, slash), owner)
        .pipe(
          Effect.catchIf(PathAccess.isNotAFolder, () =>
            PathAccess.refused(
              file.target,
              "a parent path is a file, not a folder. Choose another path.",
            ),
          ),
        );
    }
    yield* writes.serialize(
      volume.id,
      Effect.gen(function* () {
        const replaced = yield* host
          .statPath(directory, relPath)
          .pipe(Effect.map(Option.getOrUndefined));
        if (replaced !== undefined && replaced.type !== "file") {
          return yield* PathAccess.refused(file.target, `a ${replaced.type} is in the way`);
        }
        const inodes = replaced === undefined ? 1 : 0;
        yield* access.checkRoom(volume, content.length, replaced?.size ?? 0, inodes);
        yield* access.capped(volume, content.length, writeRender(located, render));
      }),
    );
  });

  /** Before a start, under the volumes' start locks. */
  const writeIntoVolumes = Effect.fn("ManagedFiles.writeIntoVolumes")(function* (
    unit: Ids.UnitId,
    inputs: Templates.TemplateInputs,
  ) {
    for (const render of yield* renderAll(unit, inputs, "in volumes")) {
      yield* land(render).pipe(PathAccess.inPlace(render.file.target));
    }
  });

  /**
   * Overwrites the regular file at `relPath`, whoever wrote it, and keeps its owner and mode.
   * Anything else there belongs to the server and is left alone.
   */
  const redact = Effect.fn("ManagedFiles.redact")(
    function* (directory: string, relPath: string, content: string) {
      const found = yield* host
        .statPath(directory, relPath)
        .pipe(Effect.map(Option.getOrUndefined));
      if (found?.type !== "file") return false;
      const { uid, gid, mode } = found;
      yield* host.writeFileAt(directory, relPath, encoder.encode(content), { uid, gid, mode });
      yield* host.invalidateDiskUsageCache(directory);
      return true;
    },
    Effect.catchTags({ SymlinkRefused: () => Effect.succeed(false) }),
    Effect.catchIf(PathAccess.isNotAFolder, () => Effect.succeed(false)),
  );

  /** Removes the secrets from files the unit no longer manages, as `operationId` or on its own. */
  const redactDropped = Effect.fn("ManagedFiles.redactDropped")(function* (
    unit: Ids.UnitId,
    operationId: Ids.OperationId | null,
  ) {
    let failed: HostFsError | undefined;
    for (const { directory, heldBy, relPath, volumeId } of yield* readDb.read(
      dueRedactions(unit),
    )) {
      // Read again under the volume's lock, as a render or another pass may have been there since.
      const task = Effect.gen(function* () {
        const [due, places] = yield* readDb.read(
          Effect.all([dueRedactions(unit), placesIn(volumeId)], { concurrency: 1 }),
        );
        const row = due.find((each) => each.volumeId === volumeId && each.relPath === relPath);
        // A path managed again waits for its next render.
        if (row === undefined || places.some((place) => place.relPath === relPath)) return;
        const redacted = directory !== null && (yield* redact(directory, relPath, row.content));
        yield* commits.commit(
          Effect.gen(function* () {
            const sql = yield* WriteSql;
            yield* sql`
              DELETE FROM file_redaction
              WHERE unit_id = ${unit} AND volume_id = ${volumeId} AND rel_path = ${relPath}
            `;
            if (redacted) yield* UnitConfig.recordRedacted(unit, volumeId, relPath);
            return { result: undefined };
          }),
        );
      }).pipe(Effect.uninterruptible);
      const pass =
        heldBy !== null && heldBy === operationId
          ? writes.exclusive(volumeId, writes.serialize(volumeId, task))
          : // An operation that holds the volume leaves it to the next call.
            writes
              .direct(volumeId, task)
              .pipe(Effect.catchTags({ OperationBusy: () => Effect.void }));
      const outcome = yield* Effect.result(pass);
      if (Result.isFailure(outcome)) {
        if (outcome.failure._tag !== "HostFsError") return yield* outcome.failure;
        failed ??= outcome.failure;
      }
    }
    const containers = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT count(*) AS count FROM unit
          WHERE id = ${unit} AND deleted_at IS NULL AND applied_container_id IS NOT NULL
        `.pipe(Rows.count),
      ),
    );
    if (containers === 0) {
      const files = yield* readDb.read(selectFiles(unit));
      yield* pruneSources(
        unit,
        Arr.map(files, ({ id }) => sourceOf(unit, id)),
      );
    }
    if (failed !== undefined) return yield* failed;
  });

  const sourceOf = (unit: Ids.UnitId, name: string) => `${managedDir}/${unit}/${name}`;

  /** A container of an older installation may bind another directory. */
  const ownsSource = (unit: Ids.UnitId, source: string) => source.startsWith(sourceOf(unit, ""));

  /** Before a start: writes the files outside volumes, and returns how the container binds them. */
  const materialize = Effect.fn("ManagedFiles.materialize")(function* (
    unit: Ids.UnitId,
    inputs: Templates.TemplateInputs,
    user: { readonly uid: ContainerUid; readonly gid: ContainerGid },
  ) {
    const renders = yield* renderAll(unit, inputs, "outside volumes");
    if (renders.length === 0) return [];
    const refuse = (detail: string) => Conflict.make({ code: "unit_not_startable", detail });
    const secret = renders.find((render) => render.containsSecret);
    yield* host.ensureVolumeDir(managedDir, ROOT_ONLY);
    if (secret !== undefined && !(yield* host.inMemory(managedDir))) {
      return yield* refuse(
        `${secret.file.target} contains a secret, and this node keeps managed files on a disk at ${managedDir}. Mount the managed directory on tmpfs.`,
      );
    }
    const program = renders.find((render) => render.file.executable);
    if (program !== undefined && Result.isFailure(programs)) {
      return yield* refuse(
        `${program.file.target} is executable, and this node cannot run programs from ${managedDir}: ${programs.failure.message}. Fix that, then restart alloco.`,
      );
    }
    yield* host.ensureVolumeDir(`${managedDir}/${unit}`, ROOT_ONLY);
    return yield* Effect.forEach(
      renders,
      Effect.fnUntraced(function* ({ file, content, containsSecret }) {
        yield* host.writeFileAt(managedDir, `${unit}/${file.id}`, content, {
          mode: modeOf(file.executable, containsSecret, false),
          uid: containsSecret ? diskUid(user.uid) : HOST_ROOT_UID,
          gid: containsSecret ? diskGid(user.gid) : HOST_ROOT_GID,
        });
        const mount: Extract<Mount, { readonly type: "file" }> = {
          type: "file",
          source: sourceOf(unit, file.id),
          target: file.target,
        };
        return { fileId: file.id, mount, containsSecret };
      }),
      { concurrency: 1 },
    );
  });

  /** A missing source fails a start in `runc`. Without `mounted`, checks every current file. */
  const verifySources = Effect.fn("ManagedFiles.verifySources")(function* (
    unit: Ids.UnitId,
    mounted?: ReadonlyArray<string>,
  ) {
    const files = yield* readDb.read(selectFiles(unit));
    for (const source of mounted ?? Arr.map(files, ({ id }) => sourceOf(unit, id))) {
      const found = ownsSource(unit, source)
        ? yield* host.statPath(managedDir, source.slice(managedDir.length + 1))
        : Option.none();
      if (Option.isNone(found) || found.value.type !== "file") {
        return yield* NotFound.make({ resource: source });
      }
    }
  });

  /** Removes the sources that are not in `bound`: those the unit's new container uses. */
  const pruneSources = Effect.fn("ManagedFiles.pruneSources")(function* (
    unit: Ids.UnitId,
    bound: ReadonlyArray<string>,
  ) {
    const listed = yield* host.listDir(managedDir, unit, { limit: Number.MAX_SAFE_INTEGER });
    if (listed._tag !== "listed") return;
    for (const { name } of listed.entries) {
      if (!bound.includes(sourceOf(unit, name))) {
        yield* host.removePath(managedDir, `${unit}/${name}`);
      }
    }
  });

  const removeSources = (unit: Ids.UnitId) => Effect.asVoid(host.removePath(managedDir, unit));

  return {
    list,
    preview,
    create,
    update,
    delete: remove,
    materialize,
    writeIntoVolumes,
    redactDropped,
    ownsSource,
    verifySources,
    pruneSources,
    removeSources,
  };
});

export class ManagedFiles extends Context.Service<ManagedFiles>()("alloco/storage/ManagedFiles", {
  make,
}) {}

export const layer = (options: Options = {}) =>
  Layer.effect(ManagedFiles, ManagedFiles.make(options));

/** Units, deleted ones included, that `redactDropped` has work for. */
export const unitsWithDueRedactions = ReadSql.use((sql) =>
  sql`SELECT DISTINCT unit_id AS id FROM file_redaction ORDER BY unit_id`.pipe(
    Rows.all(Schema.Struct({ id: Ids.UnitId })),
    Effect.map(Arr.map(({ id }) => id)),
  ),
);
