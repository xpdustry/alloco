import { Bytes, type Catalog } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { Callout } from "../ui/Callout.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";

const pathWords = (paths: ReadonlyArray<string>) =>
  paths.length <= 1
    ? (paths[0] ?? "")
    : `${paths.slice(0, -1).join(", ")} and ${paths.at(-1) ?? ""}`;

/** Changes that the next restart settles on its own. */
export const RestartNotes = <M>(h: Html.H<M>, unit: Pick<Catalog.Unit, "config">) =>
  (unit.config?.restartNotes ?? []).map((note) => {
    const size = Bytes.format(note.sizeMiB * Bytes.MiB);
    const next = Bytes.format(note.nextSizeMiB * Bytes.MiB);
    const paths = pathWords(note.paths);
    return h.div.key(note.code).children(
      Callout(h, {
        tone: "info",
        title: "The new memory limit is live",
        children: [
          h.p.children(
            InfoPopover(h, {
              key: `paths-${note.code}`,
              view: (popover) =>
                h.span.class("contents").children(
                  popover
                    .trigger({ element: PlainButton(h), openOnHover: true, delay: 250 })
                    .class(
                      "touch-target relative cursor-help rounded-sm underline decoration-current/50 decoration-dotted underline-offset-4 focus-ring",
                    )
                    .attrs({ "aria-description": paths })
                    .children("Temporary storage"),
                  popover
                    .portal(h.div)
                    ?.children(
                      popover
                        .positioner(h.div.class(INFO_POSITIONER))
                        .children(
                          popover
                            .popup(h.div.class(INFO_POPUP.note))
                            .children(h.span.class("font-mono text-xs").children(paths)),
                        ),
                    ),
                ),
            }),
            ` keeps its ${size} cap until the next restart, which ${
              note.nextSizeMiB < note.sizeMiB ? "shrinks" : "grows"
            } it to ${next}.`,
          ),
        ],
      }),
    );
  });
