import { Bytes, type Ids, Media } from "@alloco/contract";

import type { Gate } from "../account/shared/accessGates.ts";
import type { MenuEntry } from "../ui/Menu.ts";
import type { FileProblem } from "./fileProblem.ts";
import { type FileRead, WriteFile } from "./filesApi.ts";
import type { Conflict, OpenFileModel, OpenFileProps } from "./openFileProtocol.ts";
import { encodeTextFile } from "./textFileCodec.ts";

const textIn = (read: FileRead | null) => (read?.content.kind === "text" ? read.content : null);

export const textOf = (read: FileRead) => textIn(read)?.text ?? "";

const isEdited = ({ base, draft }: OpenFileModel) => {
  const text = textIn(base);
  return text !== null && text.text !== draft;
};

/** A file that changed on disk under a draft has something to save, whatever the draft says. */
export const isUnsaved = (model: OpenFileModel) =>
  isEdited(model) || model.conflict?._tag === "Changed";

export const guardOf = (model: OpenFileModel, path: string) => ({
  unsaved: isUnsaved(model) || model.saving !== null ? path : null,
  saving: model.saving !== null && model.saving === model.draft,
});

const isSvg = (path: string) => Media.of(path)?.contentType === "image/svg+xml";

const isLarge = (size: number | null) => size !== null && size > Bytes.WHOLE_FILE_MAX;

/** Unsaved text always shows as text, so a draft never hides behind a player. */
export const kindOf = (model: OpenFileModel, path: string) => {
  if (isUnsaved(model)) return "text";
  const media = Media.of(path);
  const large = isLarge(model.size);
  if (media !== undefined && !(model.source && isSvg(path) && !large)) return media.kind;
  if (model.size === null) return "waiting";
  return large ? "large" : "text";
};

export const isConflict = ({ code, status }: FileProblem) =>
  code === "stale_revision" || code === "already_exists" || status === 404;

export const isDiskFull = ({ code }: FileProblem) => code === "disk_limit_exceeded";

const SAVE_LABELS = {
  save: { save: "Save", restart: "Save and restart", short: "Save" },
  overwrite: { save: "Overwrite", restart: "Overwrite and restart", short: "Overwrite" },
  recreate: {
    save: "Save as new file",
    restart: "Save as new and restart",
    short: "Save as new",
  },
} as const;

const modeOf = (conflict: Conflict | null) =>
  conflict === null ? "save" : conflict._tag === "Gone" ? "recreate" : "overwrite";

export const saveLabels = ({ conflict }: OpenFileModel) => SAVE_LABELS[modeOf(conflict)];

export const writeOf = (model: OpenFileModel, unitId: Ids.UnitId, path: string) => {
  const { base, draft, conflict } = model;
  const text = textIn(base);
  if (base === null || text === null || model.saving !== null || !isUnsaved(model)) return null;
  const version =
    conflict === null ? base.version : conflict._tag === "Changed" ? conflict.disk.version : null;
  return WriteFile.make({ unitId, path, text: draft, bom: text.bom, eol: text.eol, version });
};

export const sizeOf = ({ base }: OpenFileModel, text: string) => {
  const content = textIn(base);
  return content === null ? null : encodeTextFile(content, text).byteLength;
};

const only = (when: boolean, ...entries: ReadonlyArray<MenuEntry>) => (when ? entries : []);

const refused = ({ allowed, reason }: Gate) =>
  allowed ? {} : { disabled: true, ...(reason === null ? {} : { note: reason }) };

const GONE = { disabled: true, note: "This file was deleted or moved." };

export const fileEntries = (
  model: OpenFileModel,
  props: OpenFileProps,
  { phone, wrap }: { readonly phone: boolean; readonly wrap: boolean },
): ReadonlyArray<MenuEntry> => {
  const { path, write, manage } = props;
  const kind = kindOf(model, path);
  const text = kind === "text" && textIn(model.base) !== null;
  const unsaved = isUnsaved(model);
  const readable = props.readable && !props.managed;
  const groups: ReadonlyArray<ReadonlyArray<MenuEntry>> = [
    [
      ...only(text && !phone, { value: "find", label: "Find in file", icon: "search" }),
      ...only(kind === "large" && !model.binary, {
        value: "find",
        label: "Find in loaded text",
        icon: "search",
      }),
      ...only(phone && (text || (kind === "large" && !model.binary)), {
        value: "wrap",
        label: "Wrap long lines",
        icon: "wrap",
        ticked: wrap,
      }),
    ],
    [
      ...only(readable, {
        value: "download",
        label: "Download",
        icon: "download",
        ...(model.conflict?._tag === "Gone" ? GONE : {}),
      }),
      ...only(kind === "large", {
        value: "replace",
        label: "Replace with upload…",
        icon: "upload",
        ...refused(write),
      }),
      ...only(text, {
        value: "copy",
        label: "Save as…",
        icon: "duplicate",
        ...refused(write),
      }),
      ...only(phone && unsaved, {
        value: "discard",
        label: "Discard changes…",
        icon: "undo",
        danger: true,
        disabled: model.saving !== null,
      }),
    ],
    [
      ...only(isSvg(path) && !isLarge(model.size) && readable && !model.source, {
        value: "source",
        label: "Edit source",
        icon: "code",
      }),
      ...only(isSvg(path) && !isLarge(model.size) && model.source, {
        value: "source",
        label: "Show preview",
        icon: "image",
        ...(unsaved
          ? {
              disabled: true,
              note: "Save or discard your edits to see the file as it is on disk.",
            }
          : {}),
      }),
    ],
    manage === null
      ? []
      : [
          {
            value: "keys",
            label: "Manage keys in this file…",
            icon: "key",
            ...refused(manage),
          },
        ],
    only(
      phone,
      {
        value: "pin",
        label: props.pinned ? "Unpin file" : "Pin file",
        icon: props.pinned ? "pinOff" : "pin",
      },
      { value: "tree", label: "Show file tree", icon: "tree" },
    ),
  ];
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, at) =>
      group.map((entry, index) => (at > 0 && index === 0 ? { ...entry, separated: true } : entry)),
    );
};
