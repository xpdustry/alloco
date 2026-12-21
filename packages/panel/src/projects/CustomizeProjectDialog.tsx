import { useId, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { useUpdateProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { same, useEdit } from "../api/seen.ts";
import { Button } from "../ui/Button.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { DialogCancel } from "../ui/DialogCancel.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { COLOURS, suggestedLook, type Look, searchGlyphs } from "./look.ts";
import { ProjectIcon } from "./ProjectIcon.tsx";

/** Focus draws an outline so it sits outside the checked ring instead of replacing it. */
const RING =
  "peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring/35";

const SWATCH_RING =
  "peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-ring/35";

export function CustomizeProjectDialog({
  project,
  onClose,
}: {
  readonly project: Schemas["Project"];
  readonly onClose: () => void;
}) {
  const update = useCapability({ action: "project.update", targets: { project: project.id } });
  const save = useUpdateProject();
  // A null look shows the suggested one, which follows the name as it is typed.
  const edit = useEdit(project, (base) => ({ name: base.name, look: base.look ?? null }));
  const name = edit.value.name.trim();
  const { look } = edit.value;
  const changed = name !== edit.base.name || !same(look, edit.base.look ?? null);
  const blocked = !name || edit.moved || (changed && !update.allowed);
  const draft = look ?? suggestedLook(project.id, name);
  const setLook = (next: Look | null) => edit.set({ ...edit.value, look: next });
  const formId = useId();
  const submit = () => {
    if (save.isPending || blocked) return;
    if (!changed) return onClose();
    // Awaited rather than passed as onSuccess: a rename may unmount this tile from a filtered
    // list before the refresh ends. ProblemBanner shows any failure.
    void save
      .mutateAsync({ project: project.id, name, look, revision: edit.revision })
      .then(onClose, () => undefined);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!save.isPending}
      title={
        <span data-autofocus="" tabIndex={-1} className="flex items-center gap-2.5 outline-none">
          <ProjectIcon look={draft} className="size-9 [&_svg]:size-4.5" />
          <span className="min-w-0 wrap-anywhere">Customize {project.name}</span>
        </span>
      }
      description="Changes apply for everyone in this project."
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            variant="ghost"
            className="mr-auto"
            disabled={!update.allowed || save.isPending}
            onClick={() => setLook(null)}
          >
            Reset look
          </Button>
          <DialogCancel disabled={save.isPending} onClick={onClose} />
          <Button
            variant="default"
            form={formId}
            type="submit"
            loading={save.isPending}
            disabled={blocked}
          >
            Save
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
          className="contents"
        >
          <Field label="Name" error={changed ? update.reason : null}>
            {(id) => (
              <Input
                id={id}
                value={edit.value.name}
                disabled={!update.allowed || save.isPending}
                onChange={(event) => edit.set({ ...edit.value, name: event.target.value })}
              />
            )}
          </Field>
          {update.state === "failed" ? (
            <ProblemBanner error={update.error} onRetry={update.retry} />
          ) : null}
          {changed && !update.allowed && update.state !== "checking" ? (
            <Button type="button" size="sm" variant="outline" onClick={edit.restart}>
              Discard changes
            </Button>
          ) : null}
          <ChangedSince moved={edit.moved && !save.isPending} onRestart={edit.restart} />
          <ProblemBanner error={save.error} />
        </form>
        <Appearance draft={draft} setDraft={setLook} disabled={!update.allowed || save.isPending} />
      </div>
    </Dialog>
  );
}

function Appearance({
  draft,
  setDraft,
  disabled,
}: {
  readonly draft: Look;
  readonly setDraft: (next: Look) => void;
  readonly disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const group = useId();
  const found = searchGlyphs(query);
  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-2">
        <span id={`${group}-colour`} className="text-xs text-muted-foreground">
          Colour
        </span>
        <div
          role="radiogroup"
          aria-labelledby={`${group}-colour`}
          className="grid grid-cols-8 justify-items-center gap-y-1 px-1 py-1 sm:gap-1 sm:not-pointer-coarse:grid-cols-16"
        >
          {COLOURS.map((colour) => (
            <Tooltip key={colour.id} content={colour.label}>
              <label className="relative grid h-6 w-full place-items-center pointer-coarse:h-11">
                <input
                  type="radio"
                  name={`${group}-colour`}
                  aria-label={colour.label}
                  className="peer sr-only"
                  checked={draft.color === colour.id}
                  onChange={() => setDraft({ ...draft, color: colour.id })}
                />
                <span
                  className={cn(
                    "block size-6 cursor-pointer rounded-full ring-offset-2 ring-offset-background",
                    colour.swatch,
                    SWATCH_RING,
                  )}
                />
              </label>
            </Tooltip>
          ))}
        </div>
      </div>
      <QuickFilter label="Search icons" value={query} onChange={setQuery} />
      {found.length === 0 ? (
        <p role="status" className="py-2 text-sm wrap-anywhere text-muted-foreground">
          No icons match "{query.trim()}".
        </p>
      ) : (
        <div
          role="radiogroup"
          aria-label="Icon"
          className="grid grid-cols-5 gap-1 p-1 min-[360px]:grid-cols-6 min-[420px]:grid-cols-8"
        >
          {found.map(({ id, glyph: Glyph }) => (
            <Tooltip key={id} content={id.charAt(0).toUpperCase() + id.slice(1)}>
              <label className="relative h-9 w-full pointer-coarse:h-11">
                <input
                  type="radio"
                  name={`${group}-icon`}
                  aria-label={id}
                  className="peer sr-only"
                  checked={draft.icon === id}
                  onChange={() => setDraft({ ...draft, icon: id })}
                />
                <span
                  className={cn(
                    "flex size-full cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors peer-checked:bg-muted peer-checked:text-foreground hover:bg-muted hover:text-foreground [&_svg]:size-4",
                    RING,
                  )}
                >
                  <Glyph aria-hidden />
                </span>
              </label>
            </Tooltip>
          ))}
        </div>
      )}
    </fieldset>
  );
}
