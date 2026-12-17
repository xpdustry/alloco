/** What moving entries into a folder would rename, and when it cannot be done. */
import type { Schemas } from "../api/client.ts";
import { nameOf } from "./download.ts";
import { isBelowRow, joinPath } from "./tree.ts";
import { parentOf } from "./workspace.ts";

type Mounts = ReadonlyArray<Pick<Schemas["UnitMount"], "target" | "volumeId" | "readOnly">>;

export interface PathMove {
  readonly from: string;
  readonly to: string;
}

const holds = (folder: string, path: string) => path === folder || isBelowRow(path, folder);

const mountOf = (mounts: Mounts, path: string) =>
  mounts
    .filter((mount) => holds(mount.target, path))
    .toSorted((a, b) => b.target.length - a.target.length)[0];

/** False off the volumes and on a read-only mount, where the node refuses every change. */
export const isWritable = (mounts: Mounts, path: string) =>
  mountOf(mounts, path)?.readOnly === false;

/** True when `shown` is one of `paths` or lies below one. */
export const within = (paths: ReadonlyArray<string>, shown: string) =>
  paths.some((path) => holds(path, shown));

/**
 * The renames that bring `paths` into `directory`, leaving out what is already there. `null` when
 * nothing would move, or when the node would refuse: another volume, a read-only one, a volume
 * itself, or a folder into itself.
 */
export const movesInto = (
  mounts: Mounts,
  paths: ReadonlyArray<string>,
  directory: string,
): ReadonlyArray<PathMove> | null => {
  if (!isWritable(mounts, directory)) return null;
  const volume = mountOf(mounts, directory)?.volumeId;
  const refused = paths.some(
    (path) =>
      !isWritable(mounts, path) ||
      mountOf(mounts, path)?.volumeId !== volume ||
      mounts.some((mount) => mount.target === path) ||
      holds(path, directory),
  );
  if (refused) return null;
  const moves = paths
    .filter((path) => parentOf(path) !== directory)
    .map((path) => ({ from: path, to: joinPath(directory, nameOf(path)) }));
  return moves.length === 0 ? null : moves;
};

export const undoOf = (moves: ReadonlyArray<PathMove>): ReadonlyArray<PathMove> =>
  moves.map(({ from, to }) => ({ from: to, to: from }));
