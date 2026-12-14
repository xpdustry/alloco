import { useId, useState } from "react";

import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { COLOURS, suggestedLook, type Look, saveLook, searchGlyphs } from "./look.ts";
import { ProjectIcon } from "./ProjectIcon.tsx";

/** Focus draws an outline so it sits outside the checked ring instead of replacing it. */
const RING =
  "peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring/35";

const SWATCH_RING =
  "peer-checked:ring-2 peer-checked:ring-foreground peer-focus-visible:outline-3 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-ring/35";

/** Picks a project's icon and colour for this browser; Done saves, closing discards. */
export function IconPicker({
  project,
  name,
  look,
  onClose,
}: {
  readonly project: string;
  readonly name: string;
  readonly look: Look;
  readonly onClose: () => void;
}) {
  // Undefined leaves a suggestion automatic. Null explicitly resets a saved choice.
  const [choice, setDraft] = useState<Look | null>();
  const draft = choice === undefined ? look : (choice ?? suggestedLook(project, name));
  const [query, setQuery] = useState("");
  const group = useId();
  const found = searchGlyphs(query);
  return (
    <Dialog
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2.5">
          <ProjectIcon look={draft} className="size-9 [&_svg]:size-4.5" />
          <span className="min-w-0 wrap-anywhere">Choose icon for {name}</span>
        </span>
      }
      description="Saved in this browser."
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button variant="ghost" className="mr-auto" onClick={() => setDraft(null)}>
            Reset
          </Button>
          <Button
            variant="default"
            onClick={() => {
              if (choice !== undefined) saveLook(project, choice);
              onClose();
            }}
          >
            Done
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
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
      </div>
    </Dialog>
  );
}
