import { Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

export const Notable = Schema.Struct({
  path: Schema.String,
  managed: Schema.NullOr(Runtime.ManagedFile),
  patch: Schema.NullOr(Runtime.KeyPatch),
  pinned: Schema.Boolean,
});
export type Notable = typeof Notable.Type;

export const FileFilter = Schema.Literals(["all", "pinned", "managed", "keys"]);
export type FileFilter = typeof FileFilter.Type;

const MATCHES: Readonly<Record<FileFilter, (notable: Notable) => boolean>> = {
  all: () => true,
  pinned: ({ pinned }) => pinned,
  managed: ({ managed }) => managed !== null,
  keys: ({ patch }) => patch !== null,
};

export const notablesOf = (
  managed: ReadonlyArray<Runtime.ManagedFile>,
  patches: ReadonlyArray<Runtime.KeyPatch>,
  pins: ReadonlyArray<string>,
): ReadonlyArray<Notable> =>
  [
    ...new Set([
      ...managed.map(({ target }) => target),
      ...patches.map(({ target }) => target),
      ...pins,
    ]),
  ].map((path) => ({
    path,
    managed: managed.find(({ target }) => target === path) ?? null,
    patch: patches.find(({ target }) => target === path) ?? null,
    pinned: pins.includes(path),
  }));

export const pathsOf = (notables: ReadonlyArray<Notable>, filter: FileFilter) =>
  notables
    .filter(MATCHES[filter])
    .map(({ path }) => path)
    .toSorted();
