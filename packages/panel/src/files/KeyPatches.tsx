import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { useEdit, type SeenRevision } from "../api/seen.ts";
import { useSetKeyPatch } from "../api/storage.ts";
import { Button } from "../ui/Button.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Field, Input, Select, Textarea } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";

type KeyPatch = Schemas["KeyPatch"];
type Format = Schemas["PatchFormat"];

const FORMATS: ReadonlyArray<Format> = ["properties", "ini", "yaml", "json"];

const LITERALS = new Map<string, Schemas["PatchScalar"]>([
  ["true", true],
  ["false", false],
]);

const numberOr = (raw: string): Schemas["PatchScalar"] => {
  const number = Number(raw);
  return raw !== "" && Number.isFinite(number) ? number : raw;
};

const scalarOf = (raw: string) => LITERALS.get(raw) ?? numberOr(raw);

const parseEntries = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && line.includes("="))
    .map((line) => {
      const at = line.indexOf("=");
      return { key: line.slice(0, at).trim(), value: scalarOf(line.slice(at + 1).trim()) };
    });

const printEntries = (patch: KeyPatch) =>
  patch.entries.map((entry) => `${entry.key} = ${String(entry.value)}`).join("\n");

const EXTENSIONS = new Map<string, Format>([
  ["properties", "properties"],
  ["ini", "ini"],
  ["cfg", "ini"],
  ["yml", "yaml"],
  ["yaml", "yaml"],
  ["json", "json"],
]);

const formatOf = (path: string) =>
  EXTENSIONS.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) ?? "properties";

interface PatchDraft {
  readonly target: string;
  readonly format: Format;
  readonly text: string;
}

const patchDraftOf = (patch: KeyPatch): PatchDraft => ({
  target: patch.target,
  format: patch.format,
  text: printEntries(patch),
});

export function AddPatchDialog({
  unit,
  start = { target: "", fixed: false },
  onClose,
}: {
  readonly unit: string;
  readonly start?: { readonly target: string; readonly fixed: boolean };
  readonly onClose: () => void;
}) {
  const [draft, setDraft] = useState<PatchDraft>({
    target: start.target,
    format: formatOf(start.target),
    text: "",
  });
  return (
    <PatchForm
      unit={unit}
      title="Add managed keys"
      draft={draft}
      fixedTarget={start.fixed}
      revision={null}
      onDraft={setDraft}
      onClose={onClose}
    />
  );
}

export function PatchDialog({
  unit,
  patch,
  onClose,
}: {
  readonly unit: string;
  readonly patch: KeyPatch;
  readonly onClose: () => void;
}) {
  const edit = useEdit(patch, patchDraftOf);
  return (
    <PatchForm
      unit={unit}
      title="Edit managed keys"
      draft={edit.value}
      fixedTarget
      revision={edit.revision}
      moved={edit}
      onDraft={edit.set}
      onClose={onClose}
    />
  );
}

function PatchForm({
  unit,
  title,
  draft,
  fixedTarget,
  revision,
  moved,
  onDraft,
  onClose,
}: {
  readonly unit: string;
  readonly title: string;
  readonly draft: PatchDraft;
  readonly fixedTarget: boolean;
  readonly revision: SeenRevision | null;
  readonly moved?: { readonly moved: boolean; readonly restart: () => void };
  readonly onDraft: (draft: PatchDraft) => void;
  readonly onClose: () => void;
}) {
  const set = useSetKeyPatch(unit);
  const entries = parseEntries(draft.text);
  const valid = draft.target.startsWith("/") && entries.length > 0 && moved?.moved !== true;
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description="Applied on each start. Secret variables cannot be used here."
      footer={
        <>
          <DialogCancel onClick={onClose} />
          <Button
            variant="default"
            disabled={!valid}
            loading={set.isPending}
            onClick={() =>
              set.mutate(
                { target: draft.target, format: draft.format, entries, revision },
                { onSuccess: onClose },
              )
            }
          >
            Save
          </Button>
        </>
      }
    >
      {moved === undefined ? null : <ChangedSince moved={moved.moved} onRestart={moved.restart} />}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="File path" className="sm:col-span-2">
          {(id) => (
            <Input
              id={id}
              className="font-mono"
              placeholder="/data/server.properties"
              value={draft.target}
              disabled={fixedTarget}
              onChange={(event) => onDraft({ ...draft, target: event.target.value })}
            />
          )}
        </Field>
        <Field label="Format">
          {(id) => (
            <Select
              id={id}
              value={draft.format}
              options={FORMATS.map((each) => ({ value: each, label: each }))}
              onValueChange={(next) =>
                onDraft({ ...draft, format: FORMATS.find((each) => each === next) ?? "properties" })
              }
            />
          )}
        </Field>
        <Field label="Keys" className="sm:col-span-3" hint="One key = value pair per line">
          {(id, hint) => (
            <Textarea
              id={id}
              aria-describedby={hint}
              spellCheck={false}
              className="h-48"
              value={draft.text}
              onChange={(event) => onDraft({ ...draft, text: event.target.value })}
            />
          )}
        </Field>
      </div>
      <ProblemBanner className="mt-4" error={set.error} />
    </Dialog>
  );
}

export function PatchEntries({ patch }: { readonly patch: KeyPatch }) {
  return (
    <dl className="flex flex-col">
      {patch.entries.map((entry) => (
        <div
          key={entry.key}
          className="flex flex-col gap-1.5 border-b border-border/60 py-2.5 last:border-b-0"
        >
          <dt className="font-mono text-xs font-medium">{entry.key}</dt>
          <dd className="rounded-md border bg-muted/30 px-2.5 py-1.5 font-mono text-xs break-all">
            {String(entry.value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
