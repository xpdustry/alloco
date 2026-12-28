import type { Runtime } from "@alloco/contract";

export interface Notable {
  readonly path: string;
  readonly managed: Runtime.ManagedFile | null;
  readonly patch: Runtime.KeyPatch | null;
  readonly pinned: boolean;
}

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

export const pathsOf = (notables: ReadonlyArray<Notable>) =>
  notables.map(({ path }) => path).toSorted();
