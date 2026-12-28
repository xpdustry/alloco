import { Files, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";

import { Gate } from "../api/accessGates.ts";
import { FolderSort, SortKey } from "./fileListing.ts";
import { FileProblem } from "./fileProblem.ts";

const Entries = Schema.Array(Files.FileEntry);

export const FolderAsking = UiSchema.TaggedEnum({
  Create: { kind: Schema.Literals(["file", "folder"]) },
  Rename: { entry: Files.FileEntry },
  Move: { entries: Entries },
  Compress: { entries: Entries },
  Delete: { entries: Entries },
  Replace: { archive: Schema.String, count: Schema.Finite },
});
export type FolderAsking = typeof FolderAsking.Type;

export const FolderMessage = UiSchema.TaggedEnum({
  ChangedFolder: {},
  Relisted: {},
  OpenedFolder: { path: Schema.String },
  ClickedEntry: { entry: Files.FileEntry, extend: Schema.Boolean, picks: Schema.Boolean },
  PressedText: {},
  ToggledEntry: { name: Schema.String, extend: Schema.Boolean },
  ClearedSelection: {},
  SelectedAll: {},
  ClickedSort: { by: SortKey },
  PickedOrder: { value: Schema.String },
  ToggledDotted: {},
  ToggledModes: {},
  ClickedRefresh: {},
  PickedNew: { action: Schema.String },
  PickedEntryAction: { action: Schema.String, entry: Files.FileEntry },
  Asked: { asking: FolderAsking },
  ClosedDialog: {},
  ClickedDownload: { entries: Entries },
  SubmittedName: { name: Schema.String },
  Created: { path: Schema.String },
  ClosedDelete: { confirmed: Schema.Boolean },
  ConfirmedReplace: {},
  SubmittedArchive: { archive: Schema.String, replace: Schema.Boolean },
  PickedMoves: { moves: Schema.Array(Files.FileRename) },
  SucceededChange: { done: Schema.NullOr(Schema.String), closes: Schema.Boolean },
  FailedChange: { title: Schema.String, problem: FileProblem, inline: Schema.Boolean },
  FinishedExtract: { archive: Schema.String, problem: Schema.NullOr(FileProblem) },
  PickedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  ClickedUpload: {},
  OpenedPicker: {},
  CopiedPath: { copied: Schema.Boolean },
});
export type FolderMessage = typeof FolderMessage.Type;

export const FolderEvents = UiSchema.TaggedEnum({
  OpenedFolder: { path: Schema.String },
  OpenedFile: { path: Schema.String },
  PickedFiles: { folder: Schema.String, files: Schema.Array(Schema.instanceOf(File)) },
  PickedMoves: { moves: Schema.Array(Files.FileRename) },
  PickedManaged: { action: Schema.String },
  ToggledDotted: {},
});

const FolderLook = Schema.Struct({ sort: Schema.NullOr(FolderSort), modes: Schema.Boolean });

export const FolderModel = Schema.Struct({
  /** How each folder was last sorted and shown, for coming back to it. */
  looks: Schema.Record(Schema.String, FolderLook),
  selected: Schema.Array(Schema.String),
  anchor: Schema.NullOr(Schema.String),
  extracting: Schema.Array(Schema.String),
  asking: Schema.NullOr(FolderAsking),
  /** A dialog keeps the folder it was opened in: Back can change the one on show under it. */
  asked: Schema.String,
  open: Schema.Boolean,
  pending: Schema.Boolean,
  problem: Schema.NullOr(FileProblem),
});
export type FolderModel = typeof FolderModel.Type;

const PLAIN_LOOK = { sort: null, modes: false } as const;

export const lookOf = ({ looks }: FolderModel, folder: string) => looks[folder] ?? PLAIN_LOOK;

export const FolderProps = Schema.Struct({
  unitId: Ids.UnitId,
  folder: Schema.String,
  mounts: Files.FileRoots.fields.mounts,
  write: Gate,
  manage: Gate,
  dotted: Schema.Boolean,
  /** Hidden files that stay listed, such as pinned ones. */
  kept: Schema.Array(Schema.String),
  dragged: Schema.Array(Schema.String),
  over: Schema.NullOr(Schema.String),
  landed: Schema.Array(Schema.String),
  busy: Schema.Boolean,
});
export type FolderProps = typeof FolderProps.Type;
