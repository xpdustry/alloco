import type { Files } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { plural } from "../ui/format.ts";
import { CompressFilesDialog } from "./CompressFilesDialog.ts";
import { FileNameDialog } from "./FileNameDialog.ts";
import { joinPath } from "./filePaths.ts";
import { type FileProblem, isBlockedByPermissions } from "./fileProblem.ts";
import { FolderMessage, type FolderModel, type FolderProps } from "./folderProtocol.ts";
import { MoveFilesDialog } from "./MoveFilesDialog.ts";

type Entry = Files.FileEntry;

export const itemOf = (entries: ReadonlyArray<Entry>) =>
  entries.length === 1 ? (entries[0]?.name ?? "") : plural(entries.length, "item");

const DELETES: Readonly<Record<Entry["type"], { readonly title: string; readonly note: string }>> =
  {
    directory: {
      title: "Delete this folder?",
      note: "Deletes this folder and its contents. Recovery requires a backup.",
    },
    file: {
      title: "Delete this file?",
      note: "Deletes this file. Recovery requires a backup.",
    },
    symlink: {
      title: "Delete this symlink?",
      note: "Deletes this symlink. Its target is unchanged.",
    },
    other: {
      title: "Delete this item?",
      note: "Deletes this item. Recovery requires a backup.",
    },
  };

const BLOCKED_SHOWN = 3;

/** The node names each path that it could not delete. */
const blockedLines = (detail: string) => {
  const lines = detail.split("\n").filter((line) => line.trim() !== "");
  const more = lines.length - BLOCKED_SHOWN;
  return [...lines.slice(0, BLOCKED_SHOWN), ...(more > 0 ? [`And ${more} more`] : [])];
};

const explainBlocked = (problem: FileProblem): FileProblem =>
  isBlockedByPermissions(problem)
    ? {
        ...problem,
        title: "Permissions blocked some deletions",
        detail:
          "The owner needs write and execute permission on these folders. Change that in the server's shell, then try again.",
        points: blockedLines(problem.detail ?? ""),
      }
    : problem;

const deletion = (entries: ReadonlyArray<Entry>, folder: string) => {
  const [only, ...others] = entries;
  if (only !== undefined && others.length === 0) {
    const { title, note } = DELETES[only.type];
    return { title, target: joinPath(folder, only.name), notes: [note] };
  }
  const folders = entries.some(({ type }) => type === "directory");
  return {
    title: `Delete ${plural(entries.length, "item")}?`,
    items: {
      label: "Items to delete",
      names: entries.map(({ name, type }) => (type === "directory" ? `${name}/` : name)),
    },
    notes: [
      `${folders ? "Folders are deleted with their contents. " : ""}Recovery requires a backup.`,
    ],
  };
};

type Naming = Extract<NonNullable<FolderModel["asking"]>, { readonly _tag: "Create" | "Rename" }>;

const namingWords = (asking: Naming) => {
  if (asking._tag === "Rename") {
    const { name } = asking.entry;
    return { title: `Rename ${name}`, current: name, submitLabel: "Rename" };
  }
  return asking.kind === "file"
    ? {
        title: "New file",
        current: "",
        submitLabel: "Create file",
        placeholder: "server.properties",
      }
    : { title: "New folder", current: "", submitLabel: "Create folder" };
};

const NameEntry = (
  h: Html.H<FolderMessage>,
  asking: Naming,
  state: Pick<FolderModel, "open" | "pending" | "problem"> & {
    readonly folder: string;
    readonly taken: ReadonlyArray<string>;
  },
) =>
  FileNameDialog(h, {
    key: asking._tag,
    props: { ...state, ...namingWords(asking) },
    onEmit: {
      Submitted: ({ name }) => FolderMessage.SubmittedName({ name }),
      Closed: () => FolderMessage.ClosedDialog(),
    },
  });

export const FolderDialogs = (
  h: Html.H<FolderMessage>,
  { asking, open, pending, problem, asked }: FolderModel,
  listing: Files.FileListing | null,
  { unitId, mounts }: FolderProps,
) => {
  if (asking === null) return null;
  const taken = listing?.entries.map(({ name }) => name) ?? [];
  const closed = { Closed: () => FolderMessage.ClosedDialog() };
  switch (asking._tag) {
    case "Create":
    case "Rename":
      return NameEntry(h, asking, { open, folder: asked, taken, pending, problem });
    case "Move":
      return MoveFilesDialog(h, {
        key: "move",
        props: {
          open,
          unitId,
          folder: asked,
          names: asking.entries.map(({ name }) => name),
          mounts,
        },
        onEmit: { Picked: ({ moves }) => FolderMessage.PickedMoves({ moves }), ...closed },
      });
    case "Compress":
      return listing === null
        ? null
        : CompressFilesDialog(h, {
            key: "compress",
            props: { open, names: asking.entries.map(({ name }) => name), listing },
            onEmit: {
              Submitted: ({ archive, replace }) =>
                FolderMessage.SubmittedArchive({ archive, replace }),
              ...closed,
            },
          });
    case "Delete":
      return ConfirmDialog(h, {
        key: "delete",
        props: {
          open,
          ...deletion(asking.entries, asked),
          confirmLabel: problem === null ? "Delete" : "Try again",
          pending,
          problem: problem === null ? null : explainBlocked(problem),
        },
        onEmit: { Confirmed: () => FolderMessage.ConfirmedDelete(), ...closed },
      });
    case "Replace": {
      const items = plural(asking.count, "item");
      return ConfirmDialog(h, {
        key: "replace",
        props: {
          open,
          title: `Replace ${items} with archive contents?`,
          notes: [`Extracting ${asking.archive} replaces ${items} in ${asked}.`],
          confirmLabel: "Replace and extract",
          pending: false,
          problem: null,
        },
        onEmit: { Confirmed: () => FolderMessage.ConfirmedReplace(), ...closed },
      });
    }
  }
};
