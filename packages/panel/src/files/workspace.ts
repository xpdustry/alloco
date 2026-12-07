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

export const linkedOf = (
  mounts: ReadonlyArray<Pick<Schemas["UnitMount"], "target">>,
  requested: string | null,
) => {
  const path = requested?.trim().replace(/\/+$/u, "") ?? "";
  return path !== "" && rootOf(mounts, path) !== null ? path : null;
};

export const startOf = (
  mounts: ReadonlyArray<Pick<Schemas["UnitMount"], "target">>,
  requested: string | null,
) => linkedOf(mounts, requested) ?? mounts[0]?.target ?? "/";

export const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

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
