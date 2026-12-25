/**
 * Archive formats supported by Files, and how large an archive of a volume may be. The node detects formats by content when unpacking;
 * filenames only determine which formats to offer in the UI and which format to pack.
 * Zero imports so the panel can bundle this directly.
 */

/** Formats that Files can pack and their matching suffixes (excludes `.tar.bz2`). */
const WRITTEN = [
  ["tar.gz", [".tar.gz", ".tgz"]],
  ["tar.xz", [".tar.xz", ".txz"]],
  ["tar.zst", [".tar.zst", ".tzst"]],
  ["zip", [".zip"]],
  ["tar", [".tar"]],
] as const;

export type Format = (typeof WRITTEN)[number][0];

/** Canonical suffix offered per packable format in the panel. */
export const SUFFIXES = WRITTEN.map(([, suffixes]) => suffixes[0]);

/** Formats that Files unpacks but never packs. */
const READ_ONLY = [".tar.bz2", ".tbz2"] as const;

const endsWithAny = (name: string, suffixes: ReadonlyArray<string>) => {
  const lower = name.toLowerCase();
  return suffixes.some((suffix) => lower.endsWith(suffix));
};

/** Returns the pack format matching `name`, or `undefined` if Files cannot pack it. */
export const formatOf = (name: string): Format | undefined =>
  WRITTEN.find(([, suffixes]) => endsWithAny(name, suffixes))?.[0];

/** Returns whether `name` has an archive suffix that Files can unpack. */
export const isArchive = (name: string) =>
  formatOf(name) !== undefined || endsWithAny(name, READ_ONLY);

/**
 * The largest archive that may hold what fits in `roomBytes`. A tar adds a 512-byte header per
 * entry (more with PAX names) and pads each file to 512 bytes, and zstd frames incompressible
 * blocks, so a full volume's archive can outgrow the volume: 8,160 files of 16 KiB fill 128 MiB
 * and tar to 2.7% more. The workers check the exact footprint as they land it, so this bound is
 * generous: it refuses only what can never fit.
 */
export const archiveRoomOf = (roomBytes: number) =>
  roomBytes + Math.max(1024 * 1024, Math.ceil(roomBytes / 16));
