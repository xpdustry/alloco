import { Bytes } from "@alloco/contract";
import type { Html } from "effect/ui/html";
import { FileDrop } from "effect/ui/kit";

import { Button, buttonLook, PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import type { ChosenArchive } from "./archiveUpload.ts";

const ACCEPTED = [
  ".tar",
  ".tar.gz",
  ".tgz",
  ".tar.xz",
  ".txz",
  ".tar.zst",
  ".tzst",
  ".tar.bz2",
  ".tbz2",
  ".zip",
];

export const ArchivePicker = <M>(
  h: Html.H<M>,
  options: {
    readonly archive: ChosenArchive | null;
    readonly disabled: boolean;
    readonly refusal: string | null;
    readonly onPick: (file: File) => M;
    readonly onClear: M;
    readonly onReject: (reason: string) => M;
  },
) => {
  const { archive, refusal } = options;
  return FileDrop(h, {
    key: "archive",
    props: { accept: ACCEPTED, disabled: options.disabled },
    onEmit: {
      Picked: ({ files: [file] }) => (file === undefined ? undefined : options.onPick(file)),
      Rejected: ({ reason }) =>
        options.onReject(
          reason === "too-many-files"
            ? "Choose one archive at a time."
            : "Alloco cannot import this file type.",
        ),
    },
    view: (fileDrop) =>
      h.div
        .class("flex min-w-0 flex-col gap-2")
        .attrs({ role: "group", "aria-labelledby": h.id("archive-label") })
        .children(
          h.span.id(h.id("archive-label")).class("sr-only").children("Archive"),
          fileDrop
            .root(h.div.class("flex min-w-0 flex-col gap-2 rounded-md data-drag-over:bg-muted/50"))
            .children(
              archive === null
                ? h.p
                    .id(h.id("archive-note"))
                    .class("text-xs text-muted-foreground")
                    .children("Supports .tar, .tar.gz, .tar.zst, .tar.xz, .tar.bz2, or .zip")
                : h.div
                    .class("flex min-w-0 items-center gap-2 rounded-md border px-3 py-2")
                    .children(
                      Icon(h, "archive", "shrink-0 text-muted-foreground"),
                      h.span
                        .class("min-w-0 flex-1 font-mono text-xs wrap-anywhere text-foreground")
                        .children(
                          archive.name,
                          h.span
                            .class("ml-2 whitespace-nowrap text-muted-foreground")
                            .children(Bytes.format(archive.size)),
                        ),
                      Button(h, {
                        variant: "ghost",
                        size: "icon-xs",
                        className: "touch-target",
                        label: "Clear archive",
                        disabled: options.disabled,
                        onPress: options.onClear,
                        children: [Icon(h, "close")],
                      }),
                    ),
              fileDrop
                .trigger(
                  PlainButton(h).class(
                    buttonLook({ size: "sm", className: "touch-target self-start" }),
                  ),
                )
                .attr("aria-describedby", archive === null ? h.id("archive-note") : undefined)
                .children(archive === null ? "Choose archive…" : "Change archive…"),
            ),
          refusal === null
            ? null
            : h.p
                .class("text-xs wrap-anywhere text-destructive-foreground")
                .attr("role", "alert")
                .children(refusal),
        ),
  });
};
