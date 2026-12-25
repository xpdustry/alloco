import type { Html } from "effect/ui/html";

import { Button } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { plural } from "../ui/format.ts";
import { type DiffLine, diffLines, lineKey, partsOf } from "../ui/textLineDiff.ts";

const LOOKS = {
  same: { mark: " ", look: "text-muted-foreground", label: null },
  removed: { mark: "-", look: "bg-destructive/10 text-destructive", label: "Removed" },
  added: { mark: "+", look: "bg-success/10 text-success-foreground", label: "Added" },
} as const;

const Line = <M>(h: Html.H<M>, line: DiffLine) => {
  const { mark, look, label } = LOOKS[line.kind];
  return h.div
    .key(lineKey(line))
    .class(cn("flex gap-2 px-3 py-0.5 whitespace-pre-wrap", look))
    .children(
      h.span.class("shrink-0 select-none").attr("aria-hidden", "true").children(mark),
      label === null ? null : h.span.class("sr-only").children(label),
      h.span.class("min-w-0 wrap-anywhere").children(line.text),
    );
};

export const CompareFileDialog = <M>(
  h: Html.H<M>,
  options: {
    readonly open: boolean;
    readonly path: string;
    readonly disk: string;
    readonly mine: string;
    readonly onClose: M;
  },
) =>
  Dialog(h, {
    key: "compare",
    wide: true,
    open: options.open,
    title: "Compare with disk",
    description: `${options.path}: - is on disk now, + is your text.`,
    onClose: options.onClose,
    body: () => [
      h.div
        .class("max-h-[60dvh] overflow-y-auto rounded-lg border py-1 font-mono text-xs")
        .attrs({ tabindex: "0", role: "region", "aria-label": "Changes" })
        .children(
          options.open
            ? partsOf(diffLines(options.disk, options.mine)).map((part) =>
                part.kind === "folded"
                  ? h.div
                      .key(`folded:${part.start}`)
                      .class("bg-muted/50 px-3 py-1 text-muted-foreground")
                      .children(`${plural(part.count, "unchanged line")}`)
                  : h.div
                      .key(`lines:${part.start}`)
                      .children(part.lines.map((line) => Line(h, line))),
              )
            : [],
        ),
    ],
    footer: () => [Button(h, { onPress: options.onClose, children: ["Back to editing"] })],
  });
