import { Files, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";

import { Gate } from "../account/shared/accessGates.ts";
import { Artwork } from "../ui/Imprime.ts";
import { EditorAction, EditorFind, EditorMatches, EditorStep } from "./editorProtocol.ts";
import { FileProblem } from "./fileProblem.ts";
import { FileRead } from "./filesApi.ts";
import { KeptDraft } from "./keptDrafts.ts";

/** What each kind of open file needs from the workspace around it. */
export const FileProps = {
  unitId: Ids.UnitId,
  path: Schema.String,
  pinned: Schema.Boolean,
  up: Schema.NullOr(Schema.Struct({ to: Schema.String, label: Schema.String })),
  artwork: Schema.NullOr(Artwork),
};

export const OpenFileProps = Schema.Struct({
  ...FileProps,
  person: Schema.NullOr(Schema.String),
  /** `null` until its folder's listing says how large it is. */
  size: Schema.NullOr(Schema.Finite),
  readable: Schema.Boolean,
  managed: Schema.Boolean,
  write: Gate,
  restart: Gate,
  /** `null` once alloco manages the file or some of its keys. */
  manage: Schema.NullOr(Gate),
  uploaded: Schema.NullOr(Schema.Struct({ round: Schema.Finite, size: Schema.Finite })),
});
export type OpenFileProps = typeof OpenFileProps.Type;

export const Conflict = UiSchema.TaggedEnum({
  Changed: { disk: FileRead },
  Gone: {},
});
export type Conflict = typeof Conflict.Type;

export const OpenFileMessage = UiSchema.TaggedEnum({
  LearnedPerson: {},
  LearnedSize: { size: Schema.Finite },
  LoadedFile: { read: FileRead },
  RestoredDraft: { draft: Schema.NullOr(KeptDraft) },
  EditedText: { text: Schema.String },
  ClickedSave: {},
  PressedSaveKeys: {},
  SucceededSave: { text: Schema.String, version: Files.FileVersion },
  FailedSave: { problem: FileProblem },
  Rechecked: {},
  CheckedDisk: { found: Schema.NullOr(Conflict), writes: Schema.Finite },
  ClickedReload: {},
  ToggledCompare: { open: Schema.Boolean },
  ToggledCopying: { open: Schema.Boolean },
  SubmittedCopy: { name: Schema.String },
  SucceededCopy: { path: Schema.String },
  FailedCopy: { problem: FileProblem },
  FinishedRestart: { problem: Schema.NullOr(FileProblem) },
  ChangedHistory: { undo: Schema.Boolean, redo: Schema.Boolean },
  ChangedMatches: { matches: EditorMatches },
  ChangedFind: { find: Schema.NullOr(EditorFind) },
  RequestedFind: { search: Schema.String, replacing: Schema.Boolean },
  Stepped: { action: EditorAction, text: Schema.String },
  PickedAction: { action: Schema.String },
  ToggledDiscarding: { open: Schema.Boolean },
  ConfirmedDiscard: {},
  LeftUnsaved: {},
  ClickedCopyText: {},
  CopiedText: { copied: Schema.Boolean },
  ChangedWrap: { wrap: Schema.NullOr(Schema.Boolean) },
  ClickedPin: {},
  ClickedWrap: {},
  ClickedClose: {},
  OpenedPicker: {},
  PickedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  Uploaded: { size: Schema.Finite },
  FoundBinary: {},
});
export type OpenFileMessage = typeof OpenFileMessage.Type;

export const OpenFileEvents = UiSchema.TaggedEnum({
  Closed: {},
  Opened: { path: Schema.String },
  ToggledPin: {},
  AskedTree: {},
  AskedKeys: {},
  PickedFiles: { files: Schema.Array(Schema.instanceOf(File)), as: Schema.String },
});

export const OpenFileModel = Schema.Struct({
  size: Schema.NullOr(Schema.Finite),
  /** Whether a file too large for the editor turned out not to be text. */
  binary: Schema.Boolean,
  /** How often the menu asked to find something in a large file. */
  finds: Schema.Finite,
  source: Schema.Boolean,
  base: Schema.NullOr(FileRead),
  draft: Schema.String,
  saving: Schema.NullOr(Schema.String),
  /** How often this panel has replaced the file, which puts a read from before out of date. */
  writes: Schema.Finite,
  /** A check answered during a save, which may have changed what it found. */
  recheck: Schema.Boolean,
  restarts: Schema.Boolean,
  problem: Schema.NullOr(FileProblem),
  conflict: Schema.NullOr(Conflict),
  comparing: Schema.Boolean,
  discarding: Schema.Boolean,
  copying: Schema.Boolean,
  copyPending: Schema.Boolean,
  copyProblem: Schema.NullOr(FileProblem),
  history: Schema.Struct({ undo: Schema.Boolean, redo: Schema.Boolean }),
  find: Schema.NullOr(EditorFind),
  matches: Schema.NullOr(EditorMatches),
  step: Schema.NullOr(EditorStep),
  wrap: Schema.NullOr(Schema.Boolean),
});
export type OpenFileModel = typeof OpenFileModel.Type;
