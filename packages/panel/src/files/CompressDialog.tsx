import { Archives } from "@alloco/contract/pure";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import type { Schemas } from "../api/client.ts";
import { filesQuery } from "../api/files.ts";
import { Button } from "../ui/Button.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { Checkbox, Field, Input, Select } from "../ui/Field.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import {
  archiveCheck,
  DEFAULT_FORMAT,
  formatOf,
  replaceLabel,
  submitLabel,
  type ArchiveFormat,
} from "./archive.ts";
import { nameOf } from "./download.ts";
import { itemsOf } from "./listing.ts";
import { useTransfers, useTransferState, waitFor } from "./Transfers.tsx";
import { joinPath } from "./tree.ts";

type Entry = Schemas["FileEntry"];

export function CompressDialog({
  unit,
  directory,
  entries,
  onClose,
}: {
  readonly unit: string;
  readonly directory: string;
  readonly entries: ReadonlyArray<Entry>;
  readonly onClose: () => void;
}) {
  const formId = useId();
  const { compress } = useTransfers();
  const running = useTransferState((state) => state.running);
  const listing = useQuery(filesQuery(unit, directory));
  const [only, ...others] = entries;
  const single = only !== undefined && others.length === 0 ? only : null;
  const [name, setName] = useState(single?.name ?? (nameOf(directory) || "archive"));
  const [format, setFormat] = useState<ArchiveFormat>(DEFAULT_FORMAT);
  const [replacing, setReplacing] = useState(false);
  const trimmed = name.trim();
  const archive = `${trimmed}${format}`;
  const { problem, replaces } = archiveCheck(
    trimmed,
    archive,
    entries.map((entry) => entry.name),
    listing.data,
  );
  const ready = problem === null && (replaces === null || replacing);
  return (
    <Dialog
      open
      onClose={onClose}
      title={
        <span className="wrap-anywhere">Compress {single?.name ?? itemsOf(entries.length)}</span>
      }
      description="Creates one archive in this folder. The server keeps running, and you can cancel any time."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <GatedButton
            gate={{ allowed: running === null, reason: `${waitFor(running)}.` }}
            variant="default"
            type="submit"
            form={formId}
            disabled={!ready}
          >
            {submitLabel(replaces)}
          </GatedButton>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready || running !== null) return;
          onClose();
          compress({
            sources: entries.map((entry) => joinPath(directory, entry.name)),
            archive: joinPath(directory, archive),
            replace: replaces !== null && replacing,
          });
        }}
      >
        <Field
          label="Archive name"
          error={problem}
          hint={<span className="font-mono wrap-anywhere">{joinPath(directory, archive)}</span>}
        >
          {(id, note) => (
            <div className="flex gap-1.5">
              <Input
                id={id}
                data-autofocus
                className="font-mono text-xs"
                value={name}
                aria-describedby={note}
                onChange={(event) => {
                  setName(event.target.value);
                  setReplacing(false);
                }}
              />
              <Select
                aria-label="Archive format"
                className="w-32 shrink-0 font-mono text-xs"
                value={format}
                options={Archives.SUFFIXES.map((option) => ({ value: option, label: option }))}
                onValueChange={(next) => {
                  setFormat(formatOf(next));
                  setReplacing(false);
                }}
              />
            </div>
          )}
        </Field>
        {replaces === null ? null : (
          <Checkbox
            label={replaceLabel(replaces, archive)}
            checked={replacing}
            onCheckedChange={(checked) => setReplacing(checked)}
          />
        )}
      </form>
    </Dialog>
  );
}
