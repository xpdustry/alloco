import { useId, useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { useRenameProject } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { useEdit } from "../api/seen.ts";
import { Button } from "../ui/Button.tsx";
import { ChangedSince } from "../ui/ChangedSince.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Field, Input } from "../ui/Field.tsx";
import { ProblemBanner } from "../ui/ProblemBanner.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { COLOURS, suggestedLook, useLooks, type Look, saveLook, searchGlyphs } from "./look.ts";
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
  const rename = useRenameProject();
  const edit = useEdit(project, (base) => base.name);
  const name = edit.value.trim();
  const changed = name !== edit.base.name;
  const blocked = !name || edit.moved || (changed && !update.allowed);
  // Undefined leaves the stored choice untouched. Null restores automatic suggestions.
  const [choice, setChoice] = useState<Look | null>();
  const stored = useLooks().get(project.id);
  const draft = (choice === undefined ? stored : choice) ?? suggestedLook(project.id, name);
  const formId = useId();
  const finish = () => {
    if (choice !== undefined) saveLook(project.id, choice);
    onClose();
  };
  const submit = () => {
    if (rename.isPending || blocked) return;
    if (!changed) return finish();
    // A rename may remove this tile from a filtered list before the query refresh ends.
    // The local choice must still commit after success. ProblemBanner shows any failure.
    void rename
      .mutateAsync({ project: project.id, name, revision: edit.revision })
      .then(finish, () => undefined);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      dismissible={!rename.isPending}
      title={
        <span data-autofocus="" tabIndex={-1} className="flex items-center gap-2.5 outline-none">
          <ProjectIcon look={draft} className="size-9 [&_svg]:size-4.5" />
          <span className="min-w-0 wrap-anywhere">Customize {project.name}</span>
        </span>
      }
      description={
        update.allowed
          ? "The name changes for everyone. Icon and colour are saved in this browser."
          : "Icon and colour are saved in this browser."
      }
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            variant="ghost"
            className="mr-auto"
            disabled={rename.isPending}
            onClick={() => setChoice(null)}
          >
            Reset look
          </Button>
          <Button variant="outline" disabled={rename.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="default"
            form={formId}
            type="submit"
            loading={rename.isPending}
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
          {update.allowed || update.state === "checking" || changed ? (
            <Field label="Name" error={changed ? update.reason : null}>
              {(id) => (
                <Input
                  id={id}
                  value={edit.value}
                  disabled={!update.allowed || rename.isPending}
                  onChange={(event) => edit.set(event.target.value)}
                />
              )}
            </Field>
          ) : null}
          {update.state === "failed" ? (
            <ProblemBanner error={update.error} onRetry={update.retry} />
          ) : null}
          {changed && !update.allowed && update.state !== "checking" ? (
            <Button type="button" size="sm" variant="outline" onClick={edit.restart}>
              Discard name change
            </Button>
          ) : null}
          <ChangedSince moved={edit.moved && !rename.isPending} onRestart={edit.restart} />
          <ProblemBanner error={rename.error} />
        </form>
        <Appearance draft={draft} setDraft={setChoice} disabled={rename.isPending} />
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
          className="grid grid-cols-8 justify-items-center gap-y-1 px-1 py-1 sm:grid-cols-16 sm:gap-1"
        >
          {COLOURS.map((colour) => (
            <Tooltip key={colour.id} content={colour.label}>
              <label className="relative grid h-8 w-full place-items-center sm:h-6">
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
      <QuickFilter label="Search icons" className="w-full" value={query} onChange={setQuery} />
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
              <label className="relative h-9 w-full pointer-coarse:h-10">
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
