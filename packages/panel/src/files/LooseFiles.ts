import type { Html } from "effect/ui/html";

import type { Gate } from "../api/accessGates.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { PaneBar } from "../ui/Card.ts";
import { FileName } from "../ui/FileName.ts";
import type { Notable } from "./fileFilters.ts";
import { FileGlyph } from "./FileGlyph.ts";
import { nameOf, parentOf } from "./filePaths.ts";
import { FilesMessage } from "./filesProtocol.ts";
import { ManageMenu } from "./placeMenus.ts";

type H = Html.H<FilesMessage>;

const labelsOf = ({ managed, patch, pinned }: Notable) => [
  ...(pinned ? ["Pinned"] : []),
  ...(managed === null ? [] : ["Managed"]),
  ...(patch === null ? [] : ["Managed keys"]),
];

const LooseFile = (h: H, file: Notable) =>
  h.li
    .key(file.path)
    .class("border-b border-border/60 last:border-b-0")
    .children(
      PlainButton(h)
        .class(
          "flex min-h-13 w-full min-w-0 items-center gap-3 px-4 py-2 text-left focus-ring-inset hover:bg-accent/40 motion-safe:transition-colors",
        )
        .on("click", FilesMessage.Opened({ path: file.path, folder: false }))
        .children(
          FileGlyph(h, { type: "file" }),
          h.span
            .class("flex min-w-0 flex-1 flex-col")
            .children(
              h.span.class("text-sm font-medium").children(FileName(h, nameOf(file.path))),
              h.span
                .class("truncate font-mono text-xs text-muted-foreground")
                .children(parentOf(file.path)),
            ),
          labelsOf(file).map((label) =>
            Badge(h, { variant: "outline", size: "sm" }).key(label).children(label),
          ),
        ),
    );

/** The files of a server that has no volume. */
export const LooseFiles = (
  h: H,
  options: {
    readonly files: ReadonlyArray<Notable>;
    readonly manage: Gate;
  },
) =>
  h.section
    .key("loose")
    .class("flex min-h-0 min-w-0 flex-1 flex-col")
    .attr("aria-label", "Files outside volumes")
    .children(
      PaneBar(h, "gap-1 phone:gap-0").children(
        h.p
          .class("min-w-0 flex-1 pl-1 text-xs text-muted-foreground")
          .children("This server has no volumes to browse."),
        ManageMenu(h, options.manage),
      ),
      h.ul
        .class("min-h-0 flex-1 overflow-y-auto overscroll-contain")
        .attrs({ role: "list", "aria-label": "Files" })
        .children(options.files.map((file) => LooseFile(h, file))),
    );
