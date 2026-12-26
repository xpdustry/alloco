import { type Catalog, Ids } from "@alloco/contract";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { isPresent } from "@alloco/runtime/engine/VolumePresence.ts";
import type { Unmeasured } from "@alloco/runtime/host/DirectoryWalks.ts";
import type { HostShape } from "@alloco/runtime/host/HostResults.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { QuotaFailure } from "#storage/VolumeQuota.ts";
import { volumeLabels } from "#storage/VolumeRows.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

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
});
type Recorded = typeof RecordedRow.Type;

const NAMED = 10;

/** Longer than a walk of the volume's files may take. */
const ADOPTION_TIMEOUT = Duration.minutes(2);

const recordedVolumes = ReadSql.use((sql) =>
  sql`
    SELECT v.id, v.name, a.directory,
      json_extract(a.preparation_json, '$.engineVolume') AS engine_volume,
      v.project_id, p.organisation_id, v.cap_bytes,
      CASE json_extract(a.preparation_json, '$.quota') WHEN 'hard' THEN a.quota_project_id END
        AS hard_quota_project
    FROM volume v JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
      JOIN project p ON p.id = v.project_id
    WHERE v.deleted_at IS NULL
      AND json_extract(a.preparation_json, '$.engineVolume') IS NOT NULL
    ORDER BY v.id
  `.pipe(Rows.all(RecordedRow)),
);

/** A stalled mount can hold an inspection for ever. */
const INSPECTION_TIMEOUT = Duration.seconds(30);

const knows = (engine: EngineShape, row: Recorded) =>
  isPresent(engine, row.engine_volume, row.id).pipe(Effect.timeout(INSPECTION_TIMEOUT));

export const findLost = Effect.fn("LostVolumes.findLost")(function* (
  engine: EngineShape,
  readDb: ReadDb["Service"],
) {
  const recorded = yield* readDb.read(recordedVolumes);
  return yield* Effect.filter(
    recorded,
    (row) => Effect.map(knows(engine, row), (present) => !present),
    { concurrency: 1 },
  );
});

/** `chattr` refuses `+P` on a file, and stops there without setting its project. */
const repairOf = (project: number | string, directory: string) =>
  `chattr -R -p ${project} ${directory}; find ${directory} -type d -exec chattr +P {} +`;

type QuotaHost = Pick<
  HostShape,
  "getVolumeProject" | "getVolumeQuotaUsage" | "setVolumeQuota" | "walkTree"
>;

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
  if (unmeasured !== undefined)
    return Option.some<Escape>(Escape.Unmeasured({ reason: unmeasured.reason }));
  if (files > 1 && outside !== undefined)
    return Option.some<Escape>(Escape.Outside({ directory: outside }));
  if (!(yield* limit)) return Option.some<Escape>(Escape.Unapplied());
  const { inodesUsed } = yield* host.getVolumeQuotaUsage(directory, projectId);
  return inodesUsed >= files
    ? contained
    : Option.some<Escape>(Escape.Uncounted({ files, counted: inodesUsed }));
});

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

/**
 * Records the volumes the engine does not know, from their directories. A database restored on a
 * new host has their files but none of the engine's records. The engine refuses a missing
 * directory, so a volume whose files are gone stays lost, and so does one whose files escape its
 * hard cap or whose name another installation holds. A volume that fails or takes too long stays
 * lost and does not stop the others. An offline engine stops them all.
 */
export const adopt = Effect.fn("LostVolumes.adopt")(function* (
  engine: EngineShape,
  host: QuotaHost,
  readDb: ReadDb["Service"],
) {
  const kept = (row: Recorded, reason: string) =>
    Effect.logWarning("volume.adoption.refused").pipe(
      Effect.annotateLogs({ volumeId: row.id, directory: row.directory, reason }),
    );
  const record = (row: Recorded) =>
    engine
      .createVolume({
        name: row.engine_volume,
        kind: "volume",
        device: row.directory,
        labels: volumeLabels({
          id: row.id,
          projectId: row.project_id,
          organisationId: row.organisation_id,
        }),
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTags({
          EngineBadRequest: () => Effect.void,
          EngineConflict: (conflict) => kept(row, conflict.detail),
          EngineNotFound: () => Effect.void,
          EngineError: (error) => kept(row, error.message),
        }),
      );
  const adoptOne = Effect.fnUntraced(function* (row: Recorded) {
    const project = row.hard_quota_project;
    if (project === null) return yield* record(row);
    const { directory, cap_bytes: bytesCap } = row;
    const limit = host.setVolumeQuota(directory, {
      projectId: project,
      bytesCap,
      inodesCap: inodeCapOf(bytesCap),
    });
    const admitted = yield* findEscape(host, directory, project, Effect.as(limit, true)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(true),
          onSome: (escape) => Effect.as(kept(row, explain(escape, project, directory)), false),
        }),
      ),
      Effect.catchTags({
        // Without project quotas on this disk, alloco measures the volume itself.
        QuotaUnavailable: () => Effect.succeed(true),
        QuotaError: (error) =>
          error.errno === "ENOENT"
            ? Effect.succeed(false)
            : Effect.as(kept(row, `${error.operation} failed with ${error.errno}.`), false),
        HostFsError: (error) => Effect.as(kept(row, error.message), false),
      }),
    );
    if (admitted) yield* record(row);
  });
  const recorded = yield* readDb.read(recordedVolumes);
  yield* Effect.forEach(
    recorded,
    (row) =>
      knows(engine, row).pipe(
        Effect.flatMap((present) => (present ? Effect.void : adoptOne(row))),
        Effect.timeout(ADOPTION_TIMEOUT),
        Effect.catchCauseIf(
          (cause) =>
            !Cause.hasInterruptsOnly(cause) &&
            !Option.exists(Cause.findErrorOption(cause), (error) => error._tag === "EngineOffline"),
          (cause) =>
            Effect.logWarning("volume.adoption.failed", cause).pipe(
              Effect.annotateLogs({ volumeId: row.id, directory: row.directory }),
            ),
        ),
      ),
    { concurrency: 1, discard: true },
  );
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
    if (project === null || !(yield* knows(engine, row))) return Option.none<Escaped>();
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
  const found = yield* Effect.forEach(recorded, checkOne, { concurrency: 1 });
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

export const lostVolumesCheck = (lost: Option.Option<ReadonlyArray<Recorded>>): Check => {
  const base = { id: "lost-volumes", title: "Engine volumes" };
  if (Option.isNone(lost)) {
    return {
      ...base,
      status: "report",
      title: "Volumes could not be checked",
      found: "alloco could not compare its volumes with the engine's",
      effect: "A volume the engine lost cannot be found.",
      fix: "Check again once containerd answers and alloco has recorded its volumes again.",
    };
  }
  if (lost.value.length === 0) {
    return {
      ...base,
      status: "pass",
      found: "every prepared volume's engine volume is there",
      effect: "Servers start on, and backups copy, the volumes alloco prepared.",
      fix: null,
    };
  }
  const named = Arr.map(
    lost.value,
    ({ name, id, directory, hard_quota_project: project }) =>
      `${name} (${id}, data in ${directory}${project === null ? "" : `, quota project ${project}`})`,
  );
  return {
    ...base,
    status: "degraded",
    title: "Volumes are missing on this host",
    found: `${lost.value.length} prepared volume${lost.value.length === 1 ? "'s" : "s'"} engine volume is gone: ${listed(named, ", ")}`,
    effect:
      "Their servers do not start and their backups and restores are refused: alloco never makes a lost engine volume again empty.",
    fix: `Put each named directory back, such as by mounting the disk it was on. If it was copied there, put its files back under its quota project: \`${repairOf("PROJECT", "DIRECTORY")}\`. Then restart Alloco. If its files are gone, restore the volume from a backup.`,
  };
};
