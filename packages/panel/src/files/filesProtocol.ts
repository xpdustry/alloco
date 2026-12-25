import { Files, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";

import { Artwork } from "../ui/Imprime.ts";
import { Problem } from "../ui/problem.ts";
import { DragSignal } from "./fileDragging.ts";
import { FileFilter } from "./fileNotables.ts";
import { FileProblem } from "./fileProblem.ts";
import { PickedUploads } from "./FileTransferBar.ts";
import { HeldFile } from "./fileUploads.ts";

export const ManagedAsking = UiSchema.TaggedEnum({
  File: { folder: Schema.NullOr(Schema.String) },
  Keys: { target: Schema.String, fixed: Schema.Boolean },
});
type ManagedAsking = typeof ManagedAsking.Type;

const Picked = Schema.Array(Schema.instanceOf(File));

export const FilesMessage = UiSchema.TaggedEnum({
  ChangedPlace: {},
  ReadRoots: {},
  ReadListing: {},
  LearnedPerson: {},
  ReadDraft: { path: Schema.String, kept: Schema.Boolean },
  Opened: { path: Schema.String, folder: Schema.Boolean },
  OpenedCopy: { path: Schema.String },
  PickedRow: {
    path: Schema.String,
    folder: Schema.Boolean,
    unfold: Schema.Boolean,
  },
  ToggledFolder: { path: Schema.String, unfold: Schema.Boolean },
  ClickedFold: {},
  ShowedPane: { paned: Schema.Boolean },
  ChangedNeedle: { needle: Schema.String },
  PickedFilter: { filter: FileFilter },
  ReadDotted: { on: Schema.Boolean },
  PickedDotted: { on: Schema.Boolean },
  ReadTree: { shown: Schema.Boolean },
  ClickedTree: {},
  Dragged: { signal: DragSignal },
  HeldOver: { folder: Schema.String },
  PickedMoves: { moves: Schema.Array(Files.FileRename) },
  SucceededMove: { moves: Schema.Array(Files.FileRename) },
  FailedMove: { problem: FileProblem },
  MovedBack: { paths: Schema.Array(Schema.String) },
  Unlanded: { round: Schema.Finite },
  PickedFiles: { folder: Schema.String, files: Picked, as: Schema.optionalKey(Schema.String) },
  HeldFiles: { folder: Schema.String, files: Schema.Array(HeldFile) },
  Uploaded: { files: Schema.Array(HeldFile) },
  ChangedTransfer: { busy: Schema.Boolean },
  AskedManaged: { asking: ManagedAsking },
  ClosedManaged: {},
  ToggledPin: { path: Schema.String },
  SettledPin: {},
  FailedPin: { path: Schema.String, pinned: Schema.Boolean, problem: Problem },
  ClickedRetry: {},
});
export type FilesMessage = typeof FilesMessage.Type;

export const FilesProps = Schema.Struct({
  unitId: Ids.UnitId,
  projectId: Ids.ProjectId,
  search: Schema.String,
  /** Whether the viewer may see what the server mounts. */
  readable: Schema.Boolean,
  readsUsage: Schema.Boolean,
  up: Schema.NullOr(Schema.Struct({ to: Schema.String, label: Schema.String })),
  artwork: Schema.NullOr(Artwork),
});
export type FilesProps = typeof FilesProps.Type;

export const FilesModel = Schema.Struct({
  open: Schema.Array(Schema.String),
  /** The last file found in its folder: it stays on show once it is deleted there. */
  known: Schema.NullOr(
    Schema.Struct({ path: Schema.String, size: Schema.Finite, hidden: Schema.Boolean }),
  ),
  /** Where there is no room for both, whether the pane shows instead of the tree. */
  paned: Schema.NullOr(Schema.Boolean),
  needle: Schema.String,
  filter: FileFilter,
  dotted: Schema.Boolean,
  treeShown: Schema.Boolean,
  flipping: Schema.Boolean,
  dragged: Schema.Array(Schema.String),
  over: Schema.NullOr(Schema.String),
  landed: Schema.Struct({ round: Schema.Finite, paths: Schema.Array(Schema.String) }),
  picked: Schema.NullOr(PickedUploads),
  uploaded: Schema.NullOr(
    Schema.Struct({ path: Schema.String, round: Schema.Finite, size: Schema.Finite }),
  ),
  busy: Schema.Boolean,
  asking: Schema.NullOr(ManagedAsking),
  asked: Schema.Boolean,
  asks: Schema.Finite,
});
export type FilesModel = typeof FilesModel.Type;
