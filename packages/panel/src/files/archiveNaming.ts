import { Archives, Bytes, type Files } from "@alloco/contract";

export type ArchiveFormat = (typeof Archives.SUFFIXES)[number];

export const DEFAULT_FORMAT: ArchiveFormat = ".zip";

const TAKEN: Readonly<Record<Files.FileEntry["type"], string | null>> = {
  directory: "A folder with this name already exists here. Choose another name.",
  symlink: "A symlink with this name already exists here. Choose another name.",
  other: "An item with this name already exists here. Choose another name.",
  file: null,
};

const nameProblem = (name: string) => {
  if (name === "") return "Enter an archive name.";
  if (name.includes("/"))
    return "Name cannot contain a slash. Archives are created in the current folder.";
  return name === "." || name === ".." ? "Name cannot be . or .." : null;
};

export type Replaced =
  | { readonly kind: "file"; readonly size: number }
  | { readonly kind: "unlisted" };

export const checkArchiveName = (
  name: string,
  format: ArchiveFormat,
  sources: ReadonlyArray<string>,
  listing: Files.FileListing,
): { readonly problem: string | null; readonly replaces: Replaced | null } => {
  const archive = `${name}${format}`;
  const problem = nameProblem(name);
  if (problem !== null) return { problem, replaces: null };
  if (sources.includes(archive))
    return {
      problem: "Archive cannot overwrite a file it contains. Choose another name.",
      replaces: null,
    };
  const there = listing.entries.find((entry) => entry.name === archive);
  if (there === undefined)
    return { problem: null, replaces: listing.truncated ? { kind: "unlisted" } : null };
  return {
    problem: TAKEN[there.type],
    replaces: there.type === "file" ? { kind: "file", size: there.size } : null,
  };
};

export const replaceLabel = (replaces: Replaced, archive: string) =>
  replaces.kind === "file"
    ? `Permanently replace existing ${archive} (${Bytes.format(replaces.size)})`
    : `Replace ${archive} if it already exists (not all folder items are listed)`;

export const submitLabel = (replaces: Replaced | null) =>
  replaces === null
    ? "Compress"
    : replaces.kind === "file"
      ? "Replace and compress"
      : "Compress anyway";
