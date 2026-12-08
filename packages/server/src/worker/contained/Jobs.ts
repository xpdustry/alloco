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
});
export type BackupJob = typeof BackupJob.Type;

const RestoreJob = Schema.Struct({
  volume: Schema.String,
  archive: Schema.String,
  /** Expected archive SHA-256 hex digest; `""` skips verification. */
  sha256: Schema.String,
  room: Room,
  shared: Schema.NullOr(Schema.Struct({ ownerUid: Schema.Int, shareGid: Schema.Int })),
  exclude: Exclude,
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
  source: Schema.String,
  archive: Schema.String,
  format: Schema.String,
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
  restore: RestoreJob,
  seed: SeedJob,
  extract: ExtractJob,
  compress: CompressJob,
  rename: RenameJob,
  remove: RemoveJob,
  "resolve-user": ResolveUserJob,
} as const;
export type JobName = keyof typeof JOBS;
