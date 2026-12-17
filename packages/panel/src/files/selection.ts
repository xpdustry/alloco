/** Which entries of one folder are picked, by name. */
import { useState } from "react";

import type { Schemas } from "../api/client.ts";

type Entry = Schemas["FileEntry"];
type Names = ReadonlySet<string>;

/**
 * Flips `name`. With an `anchor` still listed, every row between the two follows it, so a range is
 * picked or dropped as a whole.
 */
export const flipped = (
  names: Names,
  order: ReadonlyArray<string>,
  name: string,
  anchor: string | null,
): Names => {
  const to = order.indexOf(name);
  const from = anchor === null ? -1 : order.indexOf(anchor);
  const range = from === -1 ? [name] : order.slice(Math.min(from, to), Math.max(from, to) + 1);
  return names.has(name) ? names.difference(new Set(range)) : names.union(new Set(range));
};

/** Why these cannot all be downloaded, or null when they can. */
export const undownloadable = (
  entries: ReadonlyArray<Pick<Entry, "type" | "managed">>,
): string | null => {
  if (entries.some((entry) => entry.type !== "file")) {
    return "Only files can be downloaded. Compress folders first.";
  }
  return entries.some((entry) => entry.managed === "hidden")
    ? "The selection includes a managed file you cannot read."
    : null;
};

/** Why these cannot all be archived, or null when they can. */
export const uncompressible = (
  entries: ReadonlyArray<Pick<Entry, "type" | "managed">>,
): string | null => {
  if (entries.some((entry) => entry.type !== "file" && entry.type !== "directory")) {
    return "Only files and folders can be compressed.";
  }
  // alloco rewrites them before each start, and they may contain secrets.
  return entries.some((entry) => entry.managed !== undefined)
    ? "The selection includes a managed file, which archives leave out."
    : null;
};

/**
 * What was picked, as the folder lists it now. `changed` when a name now holds another type: the
 * file someone agreed to delete may have become a folder. Size and date are left out, as a running
 * server keeps writing its logs and worlds.
 */
export const relisted = (
  picked: ReadonlyArray<Entry>,
  listing: Schemas["FileListing"],
): { readonly entries: ReadonlyArray<Entry>; readonly changed: boolean } => {
  const now = new Map(listing.entries.map((entry) => [entry.name, entry]));
  const entries = picked.flatMap((entry) => {
    const found = now.get(entry.name) ?? (listing.truncated ? entry : undefined);
    return found === undefined ? [] : [found];
  });
  const types = new Map(picked.map((entry) => [entry.name, entry.type]));
  return { entries, changed: entries.some((entry) => types.get(entry.name) !== entry.type) };
};

export interface Selection {
  readonly entries: ReadonlyArray<Entry>;
  readonly has: (name: string) => boolean;
  readonly flip: (name: string, extend: boolean) => void;
  readonly all: () => void;
  readonly clear: () => void;
}

export const useSelection = (rows: ReadonlyArray<Entry>): Selection => {
  const [names, setNames] = useState<Names>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const entries = rows.filter((row) => names.has(row.name));
  // Forget what left the list: a new file reusing a deleted name must not arrive already picked.
  if (entries.length !== names.size) setNames(new Set(entries.map((entry) => entry.name)));
  const order = rows.map((row) => row.name);
  if (anchor !== null && !order.includes(anchor)) setAnchor(null);
  return {
    entries,
    has: (name) => names.has(name),
    flip: (name, extend) => {
      setNames(flipped(names, order, name, extend ? anchor : null));
      setAnchor(name);
    },
    all: () => setNames(new Set(order)),
    clear: () => {
      setNames(new Set());
      setAnchor(null);
    },
  };
};
