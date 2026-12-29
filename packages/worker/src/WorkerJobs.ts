import * as Schema from "effect/Schema";

const Room = Schema.Struct({
  bytes: Schema.Int,
  inodes: Schema.NullOr(Schema.Int),
  blockBytes: Schema.Int,
});

const Owner = Schema.Struct({ uid: Schema.Int, gid: Schema.Int });

/** Volume-relative managed paths excluded from backups, restores, and Files jobs. */
const Exclude = Schema.Array(Schema.String);

const BackupJob = Schema.Struct({
  volume: Schema.String,
  archive: Schema.String,
  exclude: Exclude,
  /** Root entries left out with everything below them, whatever their kind. */
  leaveOut: Schema.Array(Schema.String),
  /** The most the compressed archive may take: what the host reserved for it. */
  maxBytes: Schema.NullOr(Schema.Int),
  /**
   * The most file contents to read into an archive, `null` for any: servers are paused meanwhile,
   * and a snapshot reads none.
   */
  maxReadBytes: Schema.NullOr(Schema.Int),
  /**
   * Where to clone the volume for a later `pack` instead of archiving it, if the filesystem can
   * clone; `null` always archives.
   */
  snapshot: Schema.NullOr(Schema.String),
});
export type BackupJob = typeof BackupJob.Type;

/** Archives the snapshot a `backup` took, as that backup would have. */
const PackJob = Schema.Struct({
  snapshot: Schema.String,
  archive: Schema.String,
  maxBytes: Schema.NullOr(Schema.Int),
});
export type PackJob = typeof PackJob.Type;

/** What a restore checks before it changes anything. */
const ArchiveCheck = {
  /** The volume's path, which the path-length rules measure against. */
  volume: Schema.String,
  archive: Schema.String,
  /**
   * `backup`: an archive alloco wrote, a zstd or plain tar whose owners and modes it keeps.
   * `upload`: an archive someone sent, any format Files extracts, landed owned by the volume's
   * owner without special bits.
   */
  source: Schema.Literals(["backup", "upload"]),
  /** Expected archive SHA-256 hex digest; `""` skips verification. */
  sha256: Schema.String,
  room: Room,
  exclude: Exclude,
};

/** A restore's first pass on its own, reading the archive alone, the volume never mounted. */
const CheckJob = Schema.Struct(ArchiveCheck);
export type CheckJob = typeof CheckJob.Type;

const RestoreJob = Schema.Struct({
  ...ArchiveCheck,
  shared: Schema.NullOr(Schema.Struct({ ownerUid: Schema.Int, shareGid: Schema.Int })),
});
export type RestoreJob = typeof RestoreJob.Type;

const SeedJob = Schema.Struct({
  image: Schema.String,
  path: Schema.String,
  volume: Schema.String,
  /** Succeed with `seeded: false` if `path` does not exist in the image. */
  optional: Schema.Boolean,
  room: Room,
  owner: Owner,
});
export type SeedJob = typeof SeedJob.Type;

const ExtractJob = Schema.Struct({
  volume: Schema.String,
  archive: Schema.String,
  /** Destination directory relative to `volume` (`""` for volume root). */
  into: Schema.String,
  staging: Schema.String,
  room: Schema.NullOr(Room),
  shared: Schema.Boolean,
  exclude: Exclude,
  /** Allow replacing existing non-directory entries; directories merge either way. */
  replace: Schema.Boolean,
});
export type ExtractJob = typeof ExtractJob.Type;

export const COMPRESS_FORMATS = ["zip", "tar", "tar.gz", "tar.xz", "tar.zst"] as const;

const CompressJob = Schema.Struct({
  volume: Schema.String,
  /** Files and folders of one folder, each packed under its own name. */
  sources: Schema.Array(Schema.String),
  archive: Schema.String,
  format: Schema.Literals(COMPRESS_FORMATS),
  maxBytes: Schema.NullOr(Schema.Int),
  exclude: Exclude,
  replace: Schema.Boolean,
});
export type CompressJob = typeof CompressJob.Type;

const RenameJob = Schema.Struct({
  volume: Schema.String,
  from: Schema.String,
  to: Schema.String,
  exclude: Exclude,
});
export type RenameJob = typeof RenameJob.Type;

const RemoveJob = Schema.Struct({ volume: Schema.String, path: Schema.String, exclude: Exclude });
export type RemoveJob = typeof RemoveJob.Type;

const ResolveUserJob = Schema.Struct({
  image: Schema.String,
  user: Schema.String,
});
export type ResolveUserJob = typeof ResolveUserJob.Type;

export const JOBS = {
  backup: BackupJob,
  pack: PackJob,
  check: CheckJob,
  restore: RestoreJob,
  seed: SeedJob,
  extract: ExtractJob,
  compress: CompressJob,
  rename: RenameJob,
  remove: RemoveJob,
  "resolve-user": ResolveUserJob,
} as const;
export type JobName = keyof typeof JOBS;
