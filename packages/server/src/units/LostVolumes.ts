import { type Catalog, Ids } from "@alloco/contract";
import { EngineError } from "@alloco/runtime/engine/EngineErrors.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { isPresent, ownedVolume } from "@alloco/runtime/engine/VolumePresence.ts";
import type { Unmeasured } from "@alloco/runtime/host/DirectoryWalks.ts";
import type { HostShape } from "@alloco/runtime/host/HostResults.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as VolumeRoots from "@alloco/runtime/host/VolumeRoots.ts";
import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { QuotaFailure } from "#storage/VolumeQuota.ts";
import { volumeLabels } from "#storage/VolumeRows.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict, NotFound } from "#store/StoreErrors.ts";

type Check = Omit<Catalog.NodeHealthCheck, "ranAt">;

const RecordedRow = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  directory: Schema.String,
  engine_volume: Schema.String,
  project_id: Ids.ProjectId,
  organisation_id: Ids.OrgId,
  cap_bytes: Schema.Int,
  /** The project its files count under; `null` for a volume without a hard cap. */
  hard_quota_project: Schema.NullOr(Schema.Int),
  /** A server that has run mounts it, or it has a backup: it can have had files. */
  was_used: Schema.Literals([0, 1]),
});
type Recorded = typeof RecordedRow.Type;

const NAMED = 10;

/** Longer than two walks of a volume's files may take. */
const CHECK_TIMEOUT = Duration.minutes(3);

const recordedVolumes = ReadSql.use((sql) =>
  sql`
    SELECT v.id, v.name, a.directory,
      json_extract(a.preparation_json, '$.engineVolume') AS engine_volume,
      v.project_id, p.organisation_id, v.cap_bytes,
      CASE json_extract(a.preparation_json, '$.quota') WHEN 'hard' THEN a.quota_project_id END
        AS hard_quota_project,
      EXISTS (SELECT 1 FROM mount m JOIN run r ON r.unit_id = m.unit_id WHERE m.volume_id = v.id)
        OR EXISTS (SELECT 1 FROM backup b WHERE b.volume_id = v.id AND b.state = 'done')
        AS was_used
    FROM volume v JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      JOIN project p ON p.id = v.project_id
    WHERE v.deleted_at IS NULL
      AND json_extract(a.preparation_json, '$.engineVolume') IS NOT NULL
    ORDER BY v.id
  `.pipe(Rows.all(RecordedRow)),
);

/** A stalled mount can hold an inspection for ever. */
const INSPECTION_TIMEOUT = Duration.seconds(30);

const inTime = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.timeoutOrElse(effect, {
    duration: INSPECTION_TIMEOUT,
    orElse: () =>
      EngineError.make({
        operation: "check volume",
        detail: `the volume's disk did not answer within ${Duration.format(INSPECTION_TIMEOUT)}.`,
      }),
  });

/** `new` when no directory was ever accepted as the volume, `lost` when the one that was is away. */
const stateOf = (engine: EngineShape, row: Recorded) =>
  ownedVolume(engine, row.engine_volume, row.id).pipe(
    Effect.as("present" as const),
    Effect.catchTags({
      VolumeLost: ({ refused }) =>
        Effect.succeed(refused?.isReplaced === true ? ("lost" as const) : ("new" as const)),
    }),
    inTime,
  );

/** Whether the volume's file system could tell its directory from another in its place. */
const isTelling = (engine: EngineShape, row: Recorded) =>
  engine.inspectVolume(row.engine_volume).pipe(
    inTime,
    Effect.map(({ root }) => root === undefined || VolumeRoots.isTelling(root)),
    Effect.orElseSucceed(() => true),
  );

/** The containers that run on another directory than the one at their volume's path, by volume. */
const mountersElsewhere = Effect.fn("LostVolumes.mountersElsewhere")(function* (
  engine: EngineShape,
) {
  const found = new Map<string, string>();
  for (const { name: container, mounts } of yield* engine.listLiveMounters) {
    for (const { name, isElsewhere } of mounts) {
      if (name !== null && isElsewhere === true) found.set(name, container);
    }
  }
  return found;
});

export const findLost = Effect.fn("LostVolumes.findLost")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
) {
  const recorded = yield* readDb.read(recordedVolumes);
  const looked = yield* Effect.forEach(
    recorded,
    (row) =>
      Effect.gen(function* () {
        if ((yield* stateOf(engine, row)) !== "present") return { row, state: "lost" } as const;
        const state = (yield* isTelling(engine, row)) ? "present" : "untold";
        return { row, state } as const;
      }).pipe(
        Effect.catchIf(
          (error) => error._tag !== "EngineOffline",
          () => Effect.succeed({ row, state: "unread" } as const),
        ),
      ),
    { concurrency: 8 },
  );
  const inState = (wanted: (typeof looked)[number]["state"]) =>
    Arr.map(
      Arr.filter(looked, ({ state }) => state === wanted),
      ({ row }) => row,
    );
  const astray = yield* mountersElsewhere(engine);
  const elsewhere = Arr.filter(inState("present"), (row) => astray.has(row.engine_volume));
  return {
    lost: inState("lost"),
    unread: inState("unread"),
    untold: inState("untold"),
    elsewhere,
  };
});

export type Lost = Effect.Success<ReturnType<typeof findLost>>;

/** `chattr` refuses `+P` on a file, and stops there without setting its project. */
const repairOf = (project: number | string, directory: string) =>
  `chattr -R -p ${project} ${directory}; find ${directory} -type d -exec chattr +P {} +`;

type QuotaHost = Pick<
  HostShape,
  "getVolumeProject" | "getVolumeQuotaUsage" | "setVolumeQuota" | "walkTree"
>;

/** A new ext4 disk has it, and is as empty as any other. */
const MADE_BY_MKFS = "lost+found";

/** The volumes without an accepted directory, and the one each was refused for, if any was there. */
type Refused = ReadonlyMap<Ids.VolumeId, VolumeRoots.DirectoryIdentity | undefined>;

type RootHost = QuotaHost & Pick<HostShape, "listDir" | "lookAtRoot" | "expectRoot">;

/**
 * What is at the volume's directory, which the host opens from now on as the one found here,
 * unless it is still the one `refused` before. A disk that did not answer says nothing about it.
 */
const lookAt = Effect.fn("LostVolumes.lookAt")(
  function* (
    host: RootHost,
    directory: string,
    refused: VolumeRoots.DirectoryIdentity | undefined,
  ) {
    const root = yield* host.lookAtRoot(directory);
    if (Option.isNone(root)) return { is: "missing" } as const;
    if (refused !== undefined && VolumeRoots.isSame(refused, root.value)) {
      return { is: "refused" } as const;
    }
    yield* host.expectRoot(directory, root.value);
    const found = yield* host.listDir(directory, "", { limit: 2 });
    if (found._tag !== "listed") return { is: "missing" } as const;
    const isEmpty = found.entries.every(({ name }) => name === MADE_BY_MKFS);
    return { is: isEmpty ? "empty" : "filled", root: root.value } as const;
  },
  inTime,
  Effect.orElseSucceed(() => ({ is: "unknown" }) as const),
);

/**
 * Counts the volume's files and directories, and checks every directory (project + inherit) and
 * regular file (project) directly so symlinks cannot mask uncharged files.
 */
const survey = Effect.fnUntraced(function* (host: QuotaHost, directory: string, projectId: number) {
  const linked = new Set<string>();
  let files = 0;
  let outside: string | undefined;
  const { unmeasured } = yield* host.walkTree(
    directory,
    (path, entry) => {
      const { type, nlink, inode, project } = entry;
      if (type !== "file" && type !== "directory") return;
      files += 1;
      const inProject =
        project !== undefined &&
        project.projectId === projectId &&
        (type === "file" || project.inherit);
      if (!inProject) {
        outside ??= path.byteLength === 0 ? directory : `${directory}/${path.toString()}`;
      }
      if (type !== "file" || nlink === 1) return;
      if (linked.has(inode)) files -= 1;
      linked.add(inode);
    },
    { fileProjects: true },
  );
  return { files, outside, unmeasured };
});

type Escape = Data.TaggedEnum<{
  Unmeasured: { readonly reason: Unmeasured["reason"] };
  Outside: { readonly directory: string };
  Unapplied: {};
  Uncounted: { readonly files: number; readonly counted: number };
}>;
const Escape = Data.taggedEnum<Escape>();

/**
 * Finds how the volume's files escape its hard cap, once `limit` has given the kernel its limits
 * again. A copy of the files or a new disk drops what the database says was applied. `limit` also
 * moves the directory into the project, so it runs only when that hides no file outside it.
 */
const findEscape = Effect.fn("LostVolumes.findEscape")(function* <E>(
  host: QuotaHost,
  directory: string,
  projectId: number,
  limit: Effect.Effect<boolean, E>,
) {
  const contained = Option.none<Escape>();
  yield* host.getVolumeProject(directory);
  const { files, outside, unmeasured } = yield* survey(host, directory, projectId);
  if (outside !== undefined && (files > 1 || unmeasured !== undefined))
    return Option.some<Escape>(Escape.Outside({ directory: outside }));
  if (!(yield* limit)) return Option.some<Escape>(Escape.Unapplied());
  if (unmeasured !== undefined)
    return Option.some<Escape>(Escape.Unmeasured({ reason: unmeasured.reason }));
  const { inodesUsed } = yield* host.getVolumeQuotaUsage(directory, projectId);
  return inodesUsed >= files
    ? contained
    : Option.some<Escape>(Escape.Uncounted({ files, counted: inodesUsed }));
});

const SILENT = `Alloco could not check it within ${Duration.format(CHECK_TIMEOUT)}. It will try again automatically.`;

const LIMIT_NAMES = { depth: "folder depth", entries: "file count", time: "time" } as const;

const explain = (escape: Escape, projectId: number, directory: string) =>
  Escape.$match(escape, {
    Unmeasured: ({ reason }) =>
      `Alloco reached its ${LIMIT_NAMES[reason]} limit before it had checked every file against the disk limit. ${
        reason === "time"
          ? "Restart Alloco to check again."
          : "Remove files the volume does not need, then restart Alloco."
      }`,
    Outside: ({ directory: outside }) =>
      `${outside} is not in quota project ${projectId}, or new files in it would not be. Run \`${repairOf(projectId, directory)}\`, then restart Alloco.`,
    Unapplied: () =>
      "Alloco could not apply this volume's kernel disk limit while quota checks were unavailable. It will retry automatically once quota checks finish.",
    Uncounted: ({ files, counted }) =>
      `Only ${counted} of its ${files} files are in quota project ${projectId}. Run \`${repairOf(projectId, directory)}\`, then restart Alloco.`,
  });

const recordOf = (row: Recorded, root: VolumeRoots.DirectoryIdentity | null) => ({
  name: row.engine_volume,
  kind: "volume" as const,
  device: row.directory,
  root,
  labels: volumeLabels({
    id: row.id,
    projectId: row.project_id,
    organisationId: row.organisation_id,
  }),
});

/**
 * Takes `root` for the volume from now on. Its disk limit is applied before that is recorded, so
 * that servers start under it. What that finds or cannot do in time stops no server:
 * `findEscaped` checks every volume again and reports it.
 */
const accept = Effect.fnUntraced(function* (
  engine: EngineShape,
  host: RootHost,
  row: Recorded,
  root: VolumeRoots.DirectoryIdentity,
) {
  const { directory, cap_bytes: bytesCap, hard_quota_project: projectId } = row;
  yield* host.expectRoot(directory, root);
  if (projectId !== null) {
    const inodesCap = inodeCapOf(bytesCap);
    const limit = host.setVolumeQuota(directory, { projectId, bytesCap, inodesCap });
    yield* findEscape(host, directory, projectId, Effect.as(limit, true)).pipe(
      Effect.timeout(CHECK_TIMEOUT),
      Effect.ignore,
    );
  }
  yield* engine.createVolume(recordOf(row, root)).pipe(
    inTime,
    Effect.onError(() => host.expectRoot(directory, null)),
  );
});

/**
 * Accepts the directory of every volume that never had one accepted: after a database was restored
 * on a new host, or by the first version that checks. An empty one is refused for a volume that
 * can have had files, as it may be the mount point of a disk that is missing. So is one that is
 * not what the volume's server runs on. A volume that had another directory is left to its disk,
 * or to an operator (`acceptVolume`).
 *
 * Every volume it refuses is returned, with the directory it was refused for: pass those as `only`
 * to look again. Files that appear in that same directory do not make it the volume's, but the
 * disk that is mounted over it does. A failure to record one fails the whole recovery, which is
 * tried again.
 */
export const adopt = Effect.fn("LostVolumes.adopt")(function* (
  engine: EngineShape,
  host: RootHost,
  readDb: ReadDb["Service"],
  only?: Refused,
) {
  const left = new Map<Ids.VolumeId, VolumeRoots.DirectoryIdentity | undefined>();
  const refused = Effect.fnUntraced(function* (
    row: Recorded,
    reason: string,
    root?: VolumeRoots.DirectoryIdentity,
  ) {
    left.set(row.id, root);
    yield* host.expectRoot(row.directory, null);
    // Looked at about every 30 seconds: only another directory is news.
    if (only !== undefined && root === undefined) return;
    yield* Effect.logWarning("volume.adoption.refused").pipe(
      Effect.annotateLogs({ volumeId: row.id, directory: row.directory, reason }),
    );
  });
  const adoptOne = Effect.fnUntraced(function* (row: Recorded) {
    const before = only?.get(row.id);
    const found = yield* lookAt(host, row.directory, before);
    if (found.is === "refused") {
      left.set(row.id, before);
      return;
    }
    if (found.is === "unknown") return yield* refused(row, "Its disk did not answer.");
    const root = found.is === "missing" ? undefined : found.root;
    const astray = yield* mountersElsewhere(engine);
    const isAstray = astray.has(row.engine_volume);
    const isEmptied = found.is === "empty" && row.was_used === 1;
    const reason = isAstray
      ? "Its server runs on another directory."
      : `Its directory is ${found.is}.`;
    const recorded =
      root === undefined || isEmptied || isAstray
        ? Effect.andThen(
            engine.createVolume(recordOf(row, null)).pipe(inTime, Effect.asVoid),
            refused(row, reason, root),
          )
        : accept(engine, host, row, root);
    yield* recorded.pipe(
      Effect.catchTags({
        EngineBadRequest: ({ detail }) => refused(row, detail, root),
        EngineConflict: ({ detail }) => refused(row, detail, root),
        EngineNotFound: ({ message }) => refused(row, message, root),
      }),
    );
  });
  /** An inspection that fails or hangs has found the volume's record. */
  const isNew = (row: Recorded) =>
    stateOf(engine, row).pipe(
      Effect.map((state) => state === "new"),
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        (error) =>
          Effect.as(
            Effect.logWarning("volume.inspection.failed", error).pipe(
              Effect.annotateLogs({ volumeId: row.id, directory: row.directory }),
            ),
            false,
          ),
      ),
    );
  const recorded = yield* readDb.read(recordedVolumes);
  yield* Effect.forEach(
    Arr.filter(recorded, ({ id }) => only?.has(id) ?? true),
    (row) => Effect.flatMap(isNew(row), (found) => (found ? adoptOne(row) : Effect.void)),
    { concurrency: 1, discard: true },
  );
  return left;
});

const rowOf = Effect.fn("LostVolumes.rowOf")(function* (
  readDb: ReadDb["Service"],
  volume: Ids.VolumeId,
) {
  const recorded = yield* readDb.read(recordedVolumes);
  const row = Arr.findFirst(recorded, ({ id }) => id === volume);
  if (Option.isNone(row)) return yield* NotFound.make({ resource: volume });
  return row.value;
});

/** What is at the volume's directory now, whether or not it was accepted. */
export const describeDirectory = Effect.fn("LostVolumes.describeDirectory")(function* (
  engine: EngineShape,
  host: RootHost,
  readDb: ReadDb["Service"],
  volume: Ids.VolumeId,
) {
  const row = yield* rowOf(readDb, volume);
  const { directory } = row;
  const root = yield* host.lookAtRoot(directory);
  if (Option.isNone(root)) {
    const none = { files: 0, bytes: 0, newestAt: null, isComplete: true, identity: null };
    return { volumeId: volume, directory, state: "missing" as const, ...none };
  }
  const state = yield* stateOf(engine, row);
  let files = 0;
  let newest = 0;
  const walked = yield* host.walkTree(
    directory,
    (_path, { type, modifiedMs }) => {
      if (type === "directory") return;
      files += 1;
      newest = Math.max(newest, modifiedMs);
    },
    { root: root.value },
  );
  return {
    volumeId: volume,
    directory,
    state: state === "present" ? ("accepted" as const) : ("refused" as const),
    files,
    bytes: walked.bytesUsed,
    newestAt: files === 0 ? null : DateTime.makeUnsafe(Math.floor(newest)),
    isComplete: walked.unmeasured === undefined,
    identity: VolumeRoots.tokenOf(root.value),
  };
});

/** Accepts the directory whose `identity` someone was shown, and no other that is there since. */
export const acceptVolume = Effect.fn("LostVolumes.acceptVolume")(function* (
  engine: EngineShape,
  host: RootHost,
  readDb: ReadDb["Service"],
  volume: Ids.VolumeId,
  identity: string,
) {
  const row = yield* rowOf(readDb, volume);
  const root = yield* host.lookAtRoot(row.directory);
  if (Option.isNone(root) || VolumeRoots.tokenOf(root.value) !== identity) {
    return yield* Conflict.make({
      code: "stale_revision",
      detail: `Another directory is at ${row.directory} now. Look at it again before you accept it.`,
    });
  }
  const astray = yield* mountersElsewhere(engine);
  const user = astray.get(row.engine_volume);
  if (user !== undefined) {
    return yield* Conflict.make({
      code: "volume_in_use",
      detail: `${user} still runs on another directory of this volume, and writes there. Stop it first.`,
    });
  }
  yield* accept(engine, host, row, root.value);
});

export interface Escaped extends Recorded {
  readonly reason: string;
  readonly unapplied?: boolean;
}

/**
 * Finds the volumes the engine still knows whose files escape their hard caps. Restoring a
 * directory from a file backup leaves the engine's record and the database as they were, but drops
 * the directory's project. `reapply` returns whether the kernel enforces the volume's limits.
 */
export const findEscaped = Effect.fn("LostVolumes.findEscaped")(function* (
  engine: EngineShape,
  host: QuotaHost,
  readDb: ReadDb["Service"],
  reapply: (volume: Ids.VolumeId) => Effect.Effect<boolean, QuotaFailure>,
) {
  const checkOne = Effect.fnUntraced(function* (row: Recorded) {
    const project = row.hard_quota_project;
    if (project === null) return Option.none<Escaped>();
    const present = yield* Effect.result(isPresent(engine, row.engine_volume, row.id));
    if (Result.isFailure(present)) {
      const error = present.failure;
      if (error._tag === "EngineOffline") return yield* error;
      const reason = `Alloco could not read its record: ${error.message} It will try again automatically.`;
      return Option.some<Escaped>({ ...row, reason, unapplied: true });
    }
    if (!present.success) return Option.none<Escaped>();
    const { directory } = row;
    const look = findEscape(host, directory, project, reapply(row.id));
    const found = yield* look.pipe(
      // A running server can delete files between the walk and the kernel's count.
      Effect.filterOrElse(
        (first) => !Option.exists(first, Escape.$is("Uncounted")),
        () => look,
      ),
      Effect.map(
        Option.map((escape) => ({
          reason: explain(escape, project, directory),
          unapplied: Escape.$is("Unapplied")(escape),
        })),
      ),
      Effect.catchTags({
        QuotaUnavailable: () => Effect.succeedNone,
        QuotaError: (error) =>
          Effect.succeedSome({
            reason: `${error.operation} failed with ${error.errno}.`,
            unapplied: false,
          }),
        HostFsError: (error) => Effect.succeedSome({ reason: error.message, unapplied: false }),
      }),
    );
    if (Option.isNone(found)) return Option.none<Escaped>();
    yield* Effect.logWarning("volume.cap.escaped").pipe(
      Effect.annotateLogs({ volumeId: row.id, directory, reason: found.value.reason }),
    );
    return Option.some<Escaped>({
      ...row,
      reason: found.value.reason,
      ...(found.value.unapplied ? { unapplied: true } : {}),
    });
  });
  const recorded = yield* readDb.read(recordedVolumes);
  const found = yield* Effect.forEach(
    recorded,
    (row) =>
      checkOne(row).pipe(
        Effect.timeoutOrElse({
          duration: CHECK_TIMEOUT,
          orElse: () => Effect.succeedSome<Escaped>({ ...row, reason: SILENT, unapplied: true }),
        }),
      ),
    { concurrency: 1 },
  );
  return Arr.getSomes(found);
});

/** Leaves out the volumes deleted, or moved to another directory, since they were checked. */
export const stillRecorded = Effect.fn("LostVolumes.stillRecorded")(function* (
  escaped: ReadonlyArray<Escaped>,
  readDb: ReadDb["Service"],
) {
  if (escaped.length === 0) return escaped;
  const recorded = yield* readDb.read(recordedVolumes);
  const directories = new Set(Arr.map(recorded, ({ directory }) => directory));
  return Arr.filter(escaped, ({ directory }) => directories.has(directory));
});

const listed = (named: ReadonlyArray<string>, separator: string) => {
  const more = named.length - NAMED;
  return `${Arr.join(Arr.take(named, NAMED), separator)}${more > 0 ? ` and ${more} more` : ""}`;
};

export const volumeCapsCheck = (escaped: ReadonlyArray<Escaped>): Check => {
  const base = { id: "volume-caps", title: "Volume disk limits" };
  if (escaped.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "no volume's files were found outside its disk limit",
      effect: "The kernel counts every file toward its volume's disk limit.",
      fix: null,
    };
  }
  return {
    ...base,
    status: "degraded",
    title: "Volumes can grow past their disk limit",
    found: `${escaped.length} volume${escaped.length === 1 ? " does" : "s do"} not have a verified disk limit: ${listed(
      Arr.map(escaped, ({ name, id, reason }) => `${name} (${id}): ${reason}`),
      " ",
    )}`,
    effect:
      "Their servers can write more than the disk limit allows, and their measured usage can be too low.",
    fix: `Stop their servers. Put each named directory's files back under its quota project: \`${repairOf("PROJECT", "DIRECTORY")}\`. Then restart Alloco.`,
  };
};

const nameOf = ({ name, id, directory }: Recorded) => `${name} (${id}, data in ${directory})`;

export const lostVolumesCheck = (found: Option.Option<Lost>): Check => {
  const base = { id: "lost-volumes", title: "Engine volumes" };
  if (Option.isNone(found)) {
    return {
      ...base,
      status: "report",
      title: "Volumes could not be checked",
      found: "alloco could not compare its volumes with the engine's",
      effect: "A volume the engine lost cannot be found.",
      fix: "Check again once containerd answers and alloco has recorded its volumes again.",
    };
  }
  const { lost, unread, untold, elsewhere } = found.value;
  const say = (rows: ReadonlyArray<Recorded>, what: string) =>
    rows.length === 0 ? [] : [`${what}: ${listed(Arr.map(rows, nameOf), ", ")}`];
  const all = Arr.join(
    [
      ...say(lost, "The files of these volumes are not in their directories"),
      ...say(elsewhere, "A server runs on another directory than the volume's"),
      ...say(unread, "Alloco could not check these volumes"),
      ...say(untold, "Alloco could not tell if the disk of these volumes were missing"),
    ],
    ". ",
  );
  if (lost.length > 0 || elsewhere.length > 0) {
    return {
      ...base,
      status: "degraded",
      title: "Volumes are not in their directories",
      found: all,
      effect:
        "Alloco does not start servers on these volumes, does not back them up or restore into them, and shows no files of them. It deleted nothing. A server that already runs on another directory keeps writing there.",
      fix: `Mount the disk each named directory was on. Alloco then finds the volume by itself. Stop a server that runs on another directory first, and copy what it wrote there if you need it. If you moved the files to a new disk, restored them, or the volume is empty on purpose, run \`alloco volume accept-directory VOLUME\`${lost.length === 0 ? "" : `, such as \`alloco volume accept-directory ${lost[0]?.id}\``}. It shows what is in the directory before you accept it.`,
    };
  }
  if (all !== "") {
    return {
      ...base,
      status: "report",
      title: "Some volumes could not be checked",
      found: all,
      effect: "If the disk of one is missing, a server can start in the empty directory below it.",
      fix:
        unread.length > 0
          ? "Check that the disk each named directory is on answers, then check again."
          : "Move the volumes to a file system that keeps the time a directory was made, such as XFS, or ext4 with 256-byte inodes.",
    };
  }
  return {
    ...base,
    status: "pass",
    found: "every prepared volume is in its directory",
    effect: "Servers start on, and backups copy, the volumes alloco prepared.",
    fix: null,
  };
};
