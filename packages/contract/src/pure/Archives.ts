/**
 * Archive formats supported by Files. The node detects formats by content when unpacking;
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
