import type { Files } from "@alloco/contract";

import { mountAt, parentOf } from "./filePaths.ts";

type Mounts = ReadonlyArray<Pick<Files.FileRoots["mounts"][number], "target">>;

interface FileLink {
  readonly path: string | null;
  readonly file: string | null;
}

/** `?path=` names a folder, `?file=` an open file. */
export const linkOf = (search: string): FileLink => {
  const asked = new URLSearchParams(search);
  return { path: asked.get("path"), file: asked.get("file") };
};

export const searchFor = (path: string, folder: boolean) =>
  `?${new URLSearchParams({ [folder ? "path" : "file"]: path }).toString()}`;

const rootOf = (mounts: Mounts, path: string) =>
  mounts
    .map(({ target }) => target)
    .filter((target) => path === target || path.startsWith(target === "/" ? "/" : `${target}/`))
    .toSorted((a, b) => b.length - a.length)[0] ?? null;

const cleaned = (asked: string | null) => {
  if (asked === null || asked === "") return null;
  const stripped = asked.replace(/\/+$/u, "");
  return stripped === "" ? "/" : stripped;
};

const linkedIn = (mounts: Mounts, asked: string | null, extra: ReadonlyArray<string>) => {
  const path = cleaned(asked);
  return path !== null && (rootOf(mounts, path) !== null || extra.includes(path)) ? path : null;
};

/** `extra` are the managed, patched and pinned files, which may lie outside every volume. */
export const placeOf = (mounts: Mounts, search: string, extra: ReadonlyArray<string>) => {
  const link = linkOf(search);
  const file = linkedIn(mounts, link.file, extra);
  const path = linkedIn(mounts, link.path, extra);
  if (file !== null) return { file, folder: parentOf(file), linked: true };
  if (path !== null && rootOf(mounts, path) === null && extra.includes(path))
    return { file: path, folder: parentOf(path), linked: true };
  return {
    file: null,
    folder: path ?? mounts[0]?.target ?? parentOf(extra[0] ?? "/"),
    linked: path !== null,
  };
};
export type FilesPlace = ReturnType<typeof placeOf>;

/** The folder that holds what the address shows, or `null` at the top of a volume. */
export const folderAbove = (mounts: Mounts, search: string): string | null => {
  const link = linkOf(search);
  const shown = linkedIn(mounts, link.file, []) ?? linkedIn(mounts, link.path, []);
  if (shown === null) return link.file === null ? null : (mounts[0]?.target ?? null);
  return shown === rootOf(mounts, shown) ? null : parentOf(shown);
};

export const isOnVolume = (mounts: Files.FileRoots["mounts"], path: string) =>
  mountAt(mounts, path) !== undefined;
