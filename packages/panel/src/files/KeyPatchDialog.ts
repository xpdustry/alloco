import { Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { cn } from "../ui/cn.ts";
import { makeFormDialog } from "../ui/makeFormDialog.ts";
import { SelectField } from "../ui/SelectField.ts";
import { FIELD_LABEL, INPUT, TextField } from "../ui/TextField.ts";
import { SetKeyPatch } from "./fileCommands.ts";

const EXTENSIONS: Readonly<Record<string, Runtime.PatchFormat>> = {
  properties: "properties",
  ini: "ini",
  cfg: "ini",
  yml: "yaml",
  yaml: "yaml",
  json: "json",
};

export const patchFormatOf = (path: string): Runtime.PatchFormat =>
  EXTENSIONS[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "properties";

const scalarOf = (raw: string): Runtime.PatchScalar => {
  if (raw === "true") return true;
  if (raw === "false") return false;
  const number = Number(raw);
  return raw !== "" && Number.isFinite(number) ? number : raw;
};

export const parsePatchEntries = (text: string): ReadonlyArray<Runtime.KeyPatchEntry> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("="))
    .map((line) => {
      const at = line.indexOf("=");
      return { key: line.slice(0, at).trim(), value: scalarOf(line.slice(at + 1).trim()) };
    })
    .filter(({ key }) => key !== "");

export const printPatchEntries = (entries: ReadonlyArray<Runtime.KeyPatchEntry>) =>
  entries.map(({ key, value }) => `${key} = ${value}`).join("\n");

const FORMATS = Runtime.PatchFormat.literals;

const Subject = Schema.Struct({
  unitId: Ids.UnitId,
  /** `null` adds keys to a file that does not have any yet. */
  patch: Schema.NullOr(Runtime.KeyPatch),
  target: Schema.String,
  fixed: Schema.Boolean,
});

const Draft = Schema.Struct({
  target: Schema.String,
  format: Runtime.PatchFormat,
  text: Schema.String,
});

const isComplete = ({ target, text }: typeof Draft.Type) =>
  target.startsWith("/") && parsePatchEntries(text).length > 0;

const draftOf = ({ patch, target }: typeof Subject.Type) =>
  patch === null
    ? { target, format: patchFormatOf(target), text: "" }
    : {
        target: patch.target,
        format: patch.format,
        text: printPatchEntries(patch.entries),
      };

const { definition } = makeFormDialog({
  name: "KeyPatchDialog",
  subject: Subject,
  draft: Draft,
  title: ({ patch }) => (patch === null ? "Add managed keys" : "Edit managed keys"),
  description: "Applied on each start. Secret variables cannot be used here.",
  submitLabel: "Save",
  seed: draftOf,
  words: { target: "the file path", format: "the format", text: "the keys" },
  nameOf: ({ patch, target }) => patch?.target ?? target,
  startsReady: ({ patch }) => patch !== null,
  blockedBy: (draft) => (isComplete(draft) ? null : "incomplete"),
  submit: (draft, { unitId, patch }) =>
    SetKeyPatch.make({
      unitId,
      target: draft.target,
      format: draft.format,
      entries: parsePatchEntries(draft.text),
      revision: patch?.revision ?? null,
    }),
  done: () => "Managed keys saved",
  body: (h, { subject: { patch, fixed }, draft, disabled, dialog, patch: update }) => [
    h.div.class("grid gap-4 sm:grid-cols-3").children(
      TextField(h, {
        key: "target",
        label: "File path",
        className: "sm:col-span-2",
        value: draft.target,
        disabled: fixed || patch !== null || disabled,
        onUpdate: (target) => update({ target }),
        decorate: (input) =>
          (fixed || patch !== null ? input : dialog.initialFocus(input))
            .class("font-mono")
            .attr("placeholder", "/data/server.properties"),
      }),
      SelectField(h, {
        key: "format",
        props: {
          label: "Format",
          labelLook: "plain",
          value: draft.format,
          options: FORMATS.map((format) => ({ value: format, label: format })),
          disabled,
        },
        onEmit: {
          Picked: ({ value }) => {
            const format = FORMATS.find((each) => each === value);
            return format === undefined ? undefined : update({ format });
          },
        },
      }),
      h.div.class("grid gap-1.5 sm:col-span-3").children(
        h.label.class(FIELD_LABEL).attr("for", h.id("keys")).children("Keys"),
        (fixed || patch !== null ? dialog.initialFocus(h.textarea) : h.textarea)
          .id(h.id("keys"))
          .class(cn(INPUT, "h-48 resize-y font-mono pointer-coarse:h-48 desk:text-xs"))
          .attrs({ spellcheck: "false", "aria-describedby": h.id("hint") })
          .value(draft.text)
          .disabled(disabled)
          .on("input", ({ value }) => update({ text: value })),
        h.p
          .id(h.id("hint"))
          .class("text-xs text-muted-foreground")
          .children("One key = value pair per line"),
      ),
    ),
  ],
});

export const KeyPatchDialog = definition;
