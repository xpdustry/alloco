import { Archives } from "@alloco/contract/pure";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import type { MenuEntry } from "../ui/Menu.tsx";
import { hides, joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

export const sorted = (entries: ReadonlyArray<Entry>) =>
  [...entries].sort((a, b) =>
    a.type === b.type
      ? a.name.localeCompare(b.name)
      : a.type === "directory"
        ? -1
        : b.type === "directory"
          ? 1
          : 0,
  );

export const visibleOf = (
  entries: ReadonlyArray<Entry>,
  directory: string,
  dotted: boolean,
  kept: ReadonlyArray<string>,
) => {
  const plain = entries.filter((entry) => !hides(joinPath(directory, entry.name), kept));
  const dotCount = entries.length - plain.length;
  return dotted ? { entries, hidden: 0, dotCount } : { entries: plain, hidden: dotCount, dotCount };
};

export const crumbsOf = (root: string, path: string) => {
  const rest = path
    .slice(root.length)
    .split("/")
    .filter((part) => part !== "");
  return rest.map((part, index) => ({
    part,
    to: joinPath(root, rest.slice(0, index + 1).join("/")),
  }));
};

export const itemsOf = (count: number) => `${count} ${count === 1 ? "item" : "items"}`;

export const newNameProblem = (
  name: string,
  taken: ReadonlyArray<Pick<Entry, "name">> | undefined,
): string | null => {
  const trimmed = name.trim();
  if (trimmed === "") return "Enter a name.";
  if (trimmed.includes("/")) return "Name cannot contain a slash.";
  if (trimmed === "." || trimmed === "..") return "Name cannot be . or ..";
  if (trimmed.includes("\0")) return "Name cannot contain a NUL character.";
  if (taken?.some((entry) => entry.name === trimmed) === true) {
    return "An item with that name already exists in this folder.";
  }
  return null;
};

export const progressOf = (sent: number, size: number) =>
  `${Math.round((sent / Math.max(size, 1)) * 100)}%`;

interface EntryHandlers {
  readonly copyPath: () => void;
  readonly download: () => void;
  readonly extract: () => void;
  readonly compress: () => void;
  readonly rename: () => void;
  readonly move: () => void;
  readonly remove: () => void;
}

export const entryActions = (
  entry: Pick<Entry, "name" | "type" | "managed">,
  write: Pick<Capability, "allowed">,
  on: EntryHandlers,
  extracting = false,
): ReadonlyArray<MenuEntry> => {
  const disabled = !write.allowed;
  const file = entry.type === "file";
  const only = (when: boolean, action: MenuEntry): ReadonlyArray<MenuEntry> =>
    when ? [action] : [];
  // Exclude managed files from archives because alloco rewrites them before each start and they may contain secrets.
  const managed = entry.managed !== undefined;
  return [
    ...only(file && entry.managed !== "hidden", {
      key: "download",
      label: "Download",
      icon: "download",
      onSelect: on.download,
    }),
    { key: "copy", label: "Copy path", icon: "copy", onSelect: on.copyPath },
    ...only(file && Archives.isArchive(entry.name), {
      key: "extract",
      label: extracting ? "Extracting…" : "Extract here",
      icon: "archive",
      disabled: disabled || extracting,
      onSelect: on.extract,
    }),
    ...only((file && !managed) || entry.type === "directory", {
      key: "compress",
      label: "Compress…",
      icon: "archive",
      disabled,
      onSelect: on.compress,
    }),
    { key: "rename", label: "Rename…", icon: "edit", disabled, onSelect: on.rename },
    { key: "move", label: "Move to…", icon: "move", disabled, onSelect: on.move },
    { key: "delete", label: "Delete…", icon: "trash", danger: true, disabled, onSelect: on.remove },
  ];
};

export const sameEntry = (shown: Entry | undefined, now: Entry | undefined) =>
  shown !== undefined &&
  now !== undefined &&
  shown.type === now.type &&
  shown.size === now.size &&
  shown.modifiedAt === now.modifiedAt;
