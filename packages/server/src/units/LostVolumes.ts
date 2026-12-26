import { type Catalog, Ids, Printable } from "@alloco/contract";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { isPresent } from "@alloco/runtime/engine/VolumePresence.ts";
import type { Unmeasured } from "@alloco/runtime/host/DirectoryWalks.ts";
import type { HostShape } from "@alloco/runtime/host/HostResults.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Arr from "effect/Array";
import * as Data from "effect/Data";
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
import * as InstallSettings from "#system/InstallSettings.ts";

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

/** Longer than two walks of a volume's files may take. */
const CHECK_TIMEOUT = Duration.minutes(3);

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
  const looked = yield* Effect.forEach(
    recorded,
    (row) =>
      knows(engine, row).pipe(
        Effect.map((present) => ({ row, state: present ? "present" : "lost" }) as const),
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
  return { lost: inState("lost"), unread: inState("unread") };
});

export type Lost = Effect.Success<ReturnType<typeof findLost>>;

/** `chattr` refuses `+P` on a file, and stops there without setting its project. */
const repairOf = (project: number, directory: string) => {
  const quoted = InstallSettings.shellQuote(directory);
  return `chattr -R -p ${project} -- ${quoted}; find ${quoted} -type d -exec chattr +P -- {} +`;
};

type QuotaHost = Pick<
  HostShape,
  "getVolumeProject" | "getVolumeQuotaUsage" | "setVolumeQuota" | "walkTree"
>;

/** A new ext4 disk has it, and is as empty as any other. */
const MADE_BY_MKFS = "lost+found";

/** What is at the volume's directory. A disk that did not answer says nothing about it. */
const lookAt = (host: Pick<HostShape, "listDir">, directory: string) =>
  host.listDir(directory, "", { limit: 2 }).pipe(
    Effect.map((found) => {
      if (found._tag !== "listed") return "missing" as const;
      const isEmpty = found.entries.every(({ name }) => name === MADE_BY_MKFS);
      return isEmpty ? ("empty" as const) : ("filled" as const);
    }),
    Effect.timeout(INSPECTION_TIMEOUT),
    Effect.orElseSucceed(() => "unknown" as const),
  );

interface Outside {
  readonly directory: string;
  /** In the project itself, but new files in it would not be. */
  readonly isMember: boolean;
}

/**
 * Counts the volume's files and directories, and checks every directory (project + inherit) and
 * regular file (project) directly so symlinks cannot mask uncharged files.
 */
const survey = Effect.fnUntraced(function* (host: QuotaHost, directory: string, projectId: number) {
  const linked = new Set<string>();
  let files = 0;
  let outside: Outside | undefined;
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
        outside ??= {
          directory: path.byteLength === 0 ? directory : `${directory}/${path.toString()}`,
          isMember: project?.projectId === projectId,
        };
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
  Outside: Outside;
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
    return Option.some<Escape>(Escape.Outside(outside));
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

const explain = (escape: Escape, projectId: number) =>
  Escape.$match(escape, {
    Unmeasured: ({ reason }) =>
      `Alloco reached its ${LIMIT_NAMES[reason]} limit before it had checked every file against the disk limit.${
        reason === "time" ? "" : " Remove files the volume does not need."
      }`,
    Outside: ({ directory: outside, isMember }) =>
      isMember
        ? `New files in ${Printable.escape(outside)} would not be in quota project ${projectId}.`
        : `${Printable.escape(outside)} is not in quota project ${projectId}.`,
    Unapplied: () => "Alloco could not set its limit yet. It tries again on its own.",
    Uncounted: ({ files, counted }) =>
      `Only ${counted} of its ${files} files count toward the limit.`,
  });

/**
 * Records the volumes the engine does not know. A database restored on a new host has their files
 * but none of the engine's records, and the engine drops the record of a volume whose directory it
 * found missing. A volume stays lost while its directory is missing or empty: a server would make
 * a new world in an empty one. A volume whose disk does not answer stays lost too, and is returned
 * to be looked at again: pass those as `only`. A failure to record one fails the whole recovery,
 * which is tried again.
 *
 * Disk limits are applied before a volume is recorded, so that servers start under them. What that
 * finds or cannot do in time stops no server: `findEscaped` checks every volume again and reports it.
 */
export const adopt = Effect.fn("LostVolumes.adopt")(function* (
  engine: EngineShape,
  host: QuotaHost & Pick<HostShape, "listDir">,
  readDb: ReadDb["Service"],
  only?: ReadonlySet<Ids.VolumeId>,
) {
  const unanswered = new Set<Ids.VolumeId>();
  const refused = (row: Recorded, reason: string) =>
    Effect.logWarning("volume.adoption.refused").pipe(
      Effect.annotateLogs({ volumeId: row.id, directory: row.directory, reason }),
    );
  const adoptOne = Effect.fnUntraced(function* (row: Recorded) {
    const { directory, cap_bytes: bytesCap, hard_quota_project: projectId } = row;
    const found = yield* lookAt(host, directory);
    if (found === "missing") return;
    if (found === "empty") return yield* refused(row, "Its directory is empty.");
    if (found === "unknown") {
      unanswered.add(row.id);
      return yield* refused(row, "Its disk did not answer. Alloco will look again.");
    }
    if (projectId !== null) {
      const inodesCap = inodeCapOf(bytesCap);
      const limit = host.setVolumeQuota(directory, { projectId, bytesCap, inodesCap });
      yield* findEscape(host, directory, projectId, Effect.as(limit, true)).pipe(
        Effect.timeout(CHECK_TIMEOUT),
        Effect.ignore,
      );
    }
    yield* engine
      .createVolume({
        name: row.engine_volume,
        kind: "volume",
        device: directory,
        labels: volumeLabels({
          id: row.id,
          projectId: row.project_id,
          organisationId: row.organisation_id,
        }),
      })
      .pipe(
        Effect.timeout(INSPECTION_TIMEOUT),
        Effect.catchTags({
          EngineBadRequest: ({ detail }) => refused(row, detail),
          EngineConflict: ({ detail }) => refused(row, detail),
          EngineNotFound: () => Effect.void,
        }),
      );
  });
  /** An inspection that fails or hangs has found the volume's record. */
  const isRecorded = (row: Recorded) =>
    knows(engine, row).pipe(
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        (error) =>
          Effect.as(
            Effect.logWarning("volume.inspection.failed", error).pipe(
              Effect.annotateLogs({ volumeId: row.id, directory: row.directory }),
            ),
            true,
          ),
      ),
    );
  const recorded = yield* readDb.read(recordedVolumes);
  yield* Effect.forEach(
    Arr.filter(recorded, ({ id }) => only?.has(id) ?? true),
    (row) => Effect.flatMap(isRecorded(row), (known) => (known ? Effect.void : adoptOne(row))),
    { concurrency: 1, discard: true },
  );
  return unanswered;
});

export interface Escaped extends Recorded {
  readonly reason: string;
  /** The host command that puts its files back under the limit. */
  readonly repair?: string;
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
          reason: explain(escape, project),
          unapplied: Escape.$is("Unapplied")(escape),
          ...(Escape.$is("Outside")(escape) || Escape.$is("Uncounted")(escape)
            ? { repair: repairOf(project, directory) }
            : {}),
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
      ...("repair" in found.value ? { repair: found.value.repair } : {}),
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

/** A volume's name, with its ID beside a volume of the same name in another project. */
const namer = (volumes: ReadonlyArray<Recorded>) => {
  const count = (name: string) => Arr.filter(volumes, (volume) => volume.name === name).length;
  return ({ name, id }: Recorded) => Printable.escape(count(name) > 1 ? `${name} (${id})` : name);
};

const listed = (volumes: ReadonlyArray<Recorded>) => {
  const more = volumes.length - NAMED;
  const names = Arr.map(Arr.take(volumes, NAMED), namer(volumes));
  return `${Arr.join(names, ", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

/** The steps of each volume, and how many volumes they leave out. */
const stepsOfEach = <V extends Recorded>(
  volumes: ReadonlyArray<V>,
  stepsOf: (volume: V, name: string) => ReadonlyArray<Catalog.HealthStep>,
): ReadonlyArray<Catalog.HealthStep> => {
  const more = volumes.length - NAMED;
  const nameOf = namer(volumes);
  return [
    ...Arr.flatMap(Arr.take(volumes, NAMED), (volume) => stepsOf(volume, nameOf(volume))),
    ...(more > 0 ? [{ text: `And ${more} more. They show here once these are fixed.` }] : []),
  ];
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
  const repairable = Arr.some(Arr.take(escaped, NAMED), ({ repair }) => repair !== undefined);
  return {
    ...base,
    status: "degraded",
    title: "Volumes can grow past their disk limit",
    found: `Alloco cannot confirm the disk limit of ${listed(escaped)}.`,
    effect: "Their servers can use more disk than allowed.",
    fix: [
      ...(repairable
        ? [
            {
              text: "Stop the servers of each volume. Run its command on the host, then restart Alloco.",
            },
          ]
        : []),
      ...stepsOfEach(escaped, ({ reason, repair }, name) => [
        { text: `${name}: ${Printable.escape(reason)}` },
        ...(repair === undefined ? [] : [{ command: repair }]),
      ]),
      ...(repairable || Arr.every(escaped, ({ unapplied }) => unapplied === true)
        ? []
        : [{ text: "Restart Alloco to check again." }]),
    ],
  };
};

const directoriesOf = (volumes: ReadonlyArray<Recorded>) =>
  stepsOfEach(volumes, ({ directory }, name) => [{ name, path: directory }]);

const mountAgain = (unread: ReadonlyArray<Recorded>) =>
  unread.length === 0
    ? []
    : [
        ...directoriesOf(unread),
        { text: "Check that the disk is mounted and responds. Then run the checks again." },
      ];

export const lostVolumesCheck = (found: Option.Option<Lost>): Check => {
  const base = { id: "lost-volumes", title: "Engine volumes" };
  if (Option.isNone(found)) {
    return {
      ...base,
      status: "report",
      title: "Volumes could not be checked",
      found: "Alloco could not compare its volumes with the engine's",
      effect: "A volume the engine lost cannot be found.",
      fix: [
        {
          text: "Check again once containerd answers and Alloco has recorded its volumes again.",
        },
      ],
    };
  }
  const { lost, unread } = found.value;
  const unreadable = unread.length === 0 ? "" : `Alloco could not check ${listed(unread)}.`;
  if (lost.length === 0) {
    return unread.length === 0
      ? {
          ...base,
          status: "pass",
          found: "every prepared volume's engine volume is there",
          effect: "Servers start on, and backups copy, the volumes Alloco prepared.",
          fix: null,
        }
      : {
          ...base,
          status: "report",
          title: "Some volumes could not be checked",
          found: unreadable,
          effect: "If the files of one are gone, Alloco cannot tell.",
          fix: mountAgain(unread),
        };
  }
  return {
    ...base,
    status: "degraded",
    title: "Volumes are missing on this host",
    found: `Alloco cannot find the files of ${listed(lost)}.${unreadable === "" ? "" : ` ${unreadable}`}`,
    effect: "Their servers do not start, and they cannot be backed up or restored.",
    fix: [
      ...(unread.length === 0 ? [] : [{ heading: "Missing" }]),
      ...directoriesOf(lost),
      {
        choices: [
          "Put the files back or mount their disk, then restart Alloco.",
          "If the files are gone, upload a backup to a new volume.",
          "To start empty, create any file in the directory, then restart Alloco.",
        ],
      },
      ...(unread.length === 0 ? [] : [{ heading: "Could not check" }]),
      ...mountAgain(unread),
    ],
  };
};
