import { Files, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import type { Html } from "effect/ui/html";

import { ConfirmDialog } from "../ui/ConfirmDialog.ts";
import { plural } from "../ui/format.ts";
import { makeConfirmAction } from "../ui/makeConfirmAction.ts";
import { CompressFilesDialog } from "./CompressFilesDialog.ts";
import { DeleteFiles } from "./fileCommands.ts";
import { FileNameDialog } from "./FileNameDialog.ts";
import { joinPath } from "./filePaths.ts";
import { FolderMessage, type FolderModel, type FolderProps } from "./folderProtocol.ts";
import { MoveFilesDialog } from "./MoveFilesDialog.ts";

type Entry = Files.FileEntry;

const itemOf = (entries: ReadonlyArray<Entry>) =>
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

const DeleteTarget = Schema.Struct({
  unitId: Ids.UnitId,
  folder: Schema.String,
  entries: Schema.Array(Files.FileEntry),
});

const singleOf = (entries: ReadonlyArray<Entry>) => (entries.length === 1 ? entries[0] : undefined);

const deleteAction = makeConfirmAction({
  name: "DeleteFilesConfirm",
  target: DeleteTarget,
  describe: ({ entries, folder }, { problem }) => {
    const only = singleOf(entries);
    const folders = entries.some(({ type }) => type === "directory");
    return {
      title:
        only === undefined ? `Delete ${plural(entries.length, "item")}?` : DELETES[only.type].title,
      ...(only === undefined
        ? {
            items: {
              label: "Items to delete",
              names: entries.map(({ name, type }) => (type === "directory" ? `${name}/` : name)),
            },
          }
        : { target: joinPath(folder, only.name) }),
      notes:
        only !== undefined
          ? [DELETES[only.type].note]
          : [
              `${folders ? "Folders are deleted with their contents. " : ""}Recovery requires a backup.`,
            ],
      confirmLabel: problem !== null ? "Try again" : "Delete",
    };
  },
  run: ({ unitId, folder, entries }) => DeleteFiles.make({ unitId, folder, entries }),
  done: ({ entries }) => (entries.length === 1 ? null : `Deleted ${itemOf(entries)}`),
});

export const DeleteFilesConfirm = deleteAction.definition;
export const DeleteFilesConfirmMessage = deleteAction.Message;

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
      return DeleteFilesConfirm(h, {
        key: "delete",
        props: { target: open ? { unitId, folder: asked, entries: asking.entries } : null },
        onEmit: {
          Closed: ({ confirmed }) => FolderMessage.ClosedDelete({ confirmed }),
        },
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
