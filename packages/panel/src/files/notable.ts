import type { Schemas } from "../api/client.ts";
import { answered, type Failure, type RemoteData } from "../api/remote.ts";

export interface Notable {
  readonly managed: Schemas["ManagedFile"] | null;
  readonly patch: Schemas["KeyPatch"] | null;
  readonly pinned: boolean;
}

export type Filter = "all" | "pinned" | "managed" | "keys";

export const FILTERS: ReadonlyArray<Exclude<Filter, "all">> = ["pinned", "managed", "keys"];

const MATCHES: Readonly<Record<Exclude<Filter, "all">, (notable: Notable) => boolean>> = {
  pinned: (notable) => notable.pinned,
  managed: (notable) => notable.managed !== null,
  keys: (notable) => notable.patch !== null,
};

export const notableOf = (
  managed: ReadonlyArray<Schemas["ManagedFile"]>,
  patches: ReadonlyArray<Schemas["KeyPatch"]>,
  pins: ReadonlyArray<string>,
): ReadonlyMap<string, Notable> => {
  const paths = new Set([
    ...managed.map((file) => file.target),
    ...patches.map((patch) => patch.target),
    ...pins,
  ]);
  return new Map(
    [...paths].map((path) => [
      path,
      {
        managed: managed.find((file) => file.target === path) ?? null,
        patch: patches.find((each) => each.target === path) ?? null,
        pinned: pins.includes(path),
      },
    ]),
  );
};

export const pathsOf = (notables: ReadonlyMap<string, Notable>, filter: Filter) =>
  [...notables]
    .filter(([, notable]) => filter === "all" || MATCHES[filter](notable))
    .map(([path]) => path)
    .toSorted();

export const countsOf = (notables: ReadonlyMap<string, Notable>) => ({
  pinned: pathsOf(notables, "pinned").length,
  managed: pathsOf(notables, "managed").length,
  keys: pathsOf(notables, "keys").length,
});

export type ManagedConfigState =
  | { readonly state: "loading" }
  | ({ readonly state: "unread" } & Failure)
  | {
      readonly state: "read";
    };

export const managedConfigStateOf = (
  reads: ReadonlyArray<RemoteData<unknown>>,
): ManagedConfigState => {
  const failed = reads.flatMap((read) => (read.state === "failed" ? [read] : []));
  const [first] = failed;
  if (first !== undefined) {
    return {
      state: "unread",
      error: first.error,
      retry: () => {
        for (const read of failed) read.retry();
      },
    };
  }
  return reads.every(answered) ? { state: "read" } : { state: "loading" };
};

export const screenOf = (
  volumes: number,
  kept: ManagedConfigState,
  notables: number,
): "workspace" | "loading" | "unread" | "empty" => {
  if (volumes > 0) return "workspace";
  if (kept.state === "loading") return "loading";
  if (kept.state === "unread") return "unread";
  return notables > 0 ? "workspace" : "empty";
};
