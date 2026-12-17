import { Archives, Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";

type Entry = Schemas["FileEntry"];

export type ArchiveFormat = (typeof Archives.SUFFIXES)[number];

/** Opens anywhere, with nothing to install. */
export const DEFAULT_FORMAT: ArchiveFormat = ".zip";

export const formatOf = (value: string): ArchiveFormat =>
  Archives.SUFFIXES.find((format) => format === value) ?? DEFAULT_FORMAT;

const nameProblem = (name: string) => {
  if (name === "") return "Enter an archive name.";
  if (name.includes("/")) {
    return "Name cannot contain a slash. Archives are created in the current folder.";
  }
  return name === "." || name === ".." ? "Name cannot be . or .." : null;
};

const TAKEN: Readonly<Record<Schemas["FileEntryType"], string | null>> = {
  directory: "A folder with this name already exists here. Choose another name.",
  symlink: "A symlink with this name already exists here. Choose another name.",
  other: "An item with this name already exists here. Choose another name.",
  file: null,
};

export type Replaces =
  | { readonly kind: "file"; readonly entry: Entry }
  | { readonly kind: "unseen"; readonly why: "truncated" | "unread" }
  | null;

const FREE = { problem: null, replaces: null } as const;

const unseen = (listing: Schemas["FileListing"] | undefined): Replaces => {
  if (listing === undefined) return { kind: "unseen", why: "unread" };
  return listing.truncated ? { kind: "unseen", why: "truncated" } : null;
};

export const archiveCheck = (
  name: string,
  archive: string,
  sources: ReadonlyArray<string>,
  listing: Schemas["FileListing"] | undefined,
): { readonly problem: string | null; readonly replaces: Replaces } => {
  const named = nameProblem(name);
  if (named !== null) return { problem: named, replaces: null };
  if (sources.includes(archive)) {
    return {
      problem: "Archive cannot overwrite a file it contains. Choose another name.",
      replaces: null,
    };
  }
  const there = listing?.entries.find((entry) => entry.name === archive);
  if (there === undefined) return { ...FREE, replaces: unseen(listing) };
  return {
    problem: TAKEN[there.type],
    replaces: there.type === "file" ? { kind: "file", entry: there } : null,
  };
};

export const replaceLabel = (replaces: NonNullable<Replaces>, archive: string) => {
  if (replaces.kind === "file") {
    return `Permanently replace existing ${archive} (${Bytes.format(replaces.entry.size)})`;
  }
  return replaces.why === "truncated"
    ? `Replace ${archive} if it already exists (not all folder items are listed)`
    : `Replace ${archive} if it already exists (folder contents could not be loaded)`;
};

const SUBMITS = {
  free: "Compress",
  file: "Replace and compress",
  unseen: "Compress anyway",
} as const;

export const submitLabel = (replaces: Replaces) => SUBMITS[replaces?.kind ?? "free"];
