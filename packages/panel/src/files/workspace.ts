import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import type { ManagedConfigState, Notable } from "./notable.ts";
import { ancestorsOf, type Row } from "./tree.ts";

export interface SelectedEntry {
  readonly path: string;
  readonly folder: boolean;
  readonly size: number;
  readonly hidden?: boolean;
}

export const selectedEntryOf = (row: Row): SelectedEntry => ({
  path: row.path,
  folder: row.folder,
  size: row.bytes,
  hidden: row.hidden,
});

export type ManagePrompt =
  | { readonly kind: "file"; readonly folder: string | null }
  | { readonly kind: "keys"; readonly target: string; readonly fixed: boolean }
  | null;

export const gateOf = (config: Capability, kept: ManagedConfigState): Capability => {
  if (!config.allowed || kept.state === "read") return config;
  return {
    state: "denied",
    allowed: false,
    reason:
      kept.state === "loading"
        ? "Loading managed files and keys for this server."
        : "Could not load managed files and keys for this server.",
  };
};

export const rootOf = (mounts: ReadonlyArray<Pick<Schemas["UnitMount"], "target">>, path: string) =>
  mounts.find((mount) => path === mount.target || path.startsWith(`${mount.target}/`))?.target ??
  null;

const cleanPath = (requested: string | null): string => {
  if (requested === null || requested === "") return "";
  const stripped = requested.replace(/\/+$/u, "");
  return stripped === "" ? "/" : stripped;
};

export const linkedOf = (
  mounts: ReadonlyArray<Pick<Schemas["UnitMount"], "target">>,
  requested: string | null,
  extra: ReadonlyArray<string> = [],
) => {
  const path = cleanPath(requested);
  return path !== "" && (rootOf(mounts, path) !== null || extra.includes(path)) ? path : null;
};

const startOf = (
  mounts: ReadonlyArray<Pick<Schemas["UnitMount"], "target">>,
  requested: string | null,
  extra: ReadonlyArray<string>,
) => linkedOf(mounts, requested, extra) ?? mounts[0]?.target ?? extra[0] ?? "/";

export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

type Mounts = ReadonlyArray<Pick<Schemas["UnitMount"], "target">>;

/** Where the Files tab's address points: `?path=` names a folder, `?file=` an open file. */
export interface FileLink {
  readonly path: string | null;
  readonly file: string | null;
}

export const linkSearchOf = (shown: Pick<SelectedEntry, "path" | "folder">) =>
  `?${new URLSearchParams({ [shown.folder ? "path" : "file"]: shown.path }).toString()}`;

/** The folder that holds what an address shows, or `null` at the top of a volume. */
export const folderAbove = (mounts: Mounts, link: FileLink): string | null => {
  const shown = linkedOf(mounts, link.file) ?? linkedOf(mounts, link.path);
  // A managed file kept off the volumes is listed beside them.
  if (shown === null) return link.file === null ? null : (mounts[0]?.target ?? null);
  return shown === rootOf(mounts, shown) ? null : parentOf(shown);
};

/**
 * The entry an address shows. Off-volume managed files open immediately; volume files open once
 * their parent listing supplies their size (a reload or deep link opens the parent folder first).
 */
export const linkedEntryOf = (
  mounts: Mounts,
  link: FileLink,
  listed: ReadonlyMap<string, SelectedEntry>,
  extra: ReadonlyArray<string> = [],
): SelectedEntry => {
  const file = linkedOf(mounts, link.file, extra);
  if (file === null) {
    const start = startOf(mounts, link.path, extra);
    return {
      path: start,
      folder: rootOf(mounts, start) !== null || !extra.includes(start),
      size: 0,
    };
  }
  const known = listed.get(file);
  if (known !== undefined) return known;
  if (extra.includes(file) && rootOf(mounts, file) === null) {
    return { path: file, folder: false, size: 0 };
  }
  const parent = parentOf(file);
  return {
    path: rootOf(mounts, parent) === null ? file : parent,
    folder: true,
    size: 0,
  };
};

export const keysTargetOf = (folder: string | null) =>
  folder === null ? "" : `${folder.replace(/\/$/u, "")}/`;

export const untouched = (read: boolean, notable: Notable | undefined) =>
  read && (notable === undefined || (notable.managed === null && notable.patch === null));

export const toggled = (open: ReadonlySet<string>, path: string, unfold: boolean) => {
  const next = new Set(open);
  if (unfold) next.add(path);
  else next.delete(path);
  return next;
};

export const openedFor = (
  open: ReadonlySet<string>,
  roots: ReadonlyArray<string>,
  shown: Pick<SelectedEntry, "path" | "folder">,
): ReadonlySet<string> =>
  new Set([...open, ...ancestorsOf(roots, shown.path), ...(shown.folder ? [shown.path] : [])]);

export const openedByPick = (
  open: ReadonlySet<string>,
  roots: ReadonlyArray<string>,
  pick: { readonly path: string; readonly unfold: boolean; readonly refocus: boolean },
): ReadonlySet<string> =>
  toggled(
    new Set([...open, ...ancestorsOf(roots, pick.path)]),
    pick.path,
    pick.unfold || (pick.refocus && open.has(pick.path)),
  );
