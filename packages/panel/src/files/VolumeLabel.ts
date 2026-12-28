import { Bytes, type Runtime } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { TooltipBox } from "../ui/Tooltip.ts";

const CIRCUMFERENCE = 2 * Math.PI * 5;

const toneOf = (part: number) =>
  part >= 0.95 ? "text-destructive" : part >= 0.8 ? "text-warning" : "text-muted-foreground";

const Ring = <M>(h: Html.H<M>, part: number) => {
  const circle = { cx: "7", cy: "7", r: "5", fill: "none", stroke: "currentColor" };
  return h.svg
    .class("size-3.5 shrink-0 -rotate-90", toneOf(part))
    .attrs({ viewBox: "0 0 14 14", "aria-hidden": "true" })
    .children(
      h.circle.attrs({ ...circle, "stroke-opacity": "0.25", "stroke-width": "2" }),
      h.circle.attrs({
        ...circle,
        "stroke-width": "2",
        "stroke-dasharray": `${Math.min(1, part) * CIRCUMFERENCE} ${CIRCUMFERENCE}`,
      }),
    );
};

/** The volume behind a root of the file tree, and how full it is. */
export const VolumeLabel = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly name: string;
    readonly readOnly: boolean;
    readonly usage: Runtime.VolumeUsage | undefined;
    readonly onPress: M;
  },
) => {
  const { name, readOnly, usage } = options;
  const measured = usage !== undefined && usage.unmeasured === undefined ? usage : null;
  const fill =
    usage === undefined
      ? ""
      : measured === null
        ? ", can't measure"
        : `, ${Bytes.format(measured.bytesUsed)} of ${Bytes.format(measured.capBytes)}`;
  return TooltipBox(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    popupClass: "flex flex-col items-start",
    trigger: (tooltip) => [
      tooltip
        .trigger(
          PlainButton(h).class("flex min-w-0 shrink items-center gap-1.5 text-muted-foreground"),
        )
        .attrs({ tabindex: "-1", "aria-hidden": "true" })
        .on("click", options.onPress)
        .children(
          readOnly ? Icon(h, "lock", "size-3 shrink-0") : null,
          h.span.class("min-w-0 truncate font-mono text-2xs").children(name),
          measured === null ? null : Ring(h, measured.bytesUsed / measured.capBytes),
        ),
    ],
    tip: [
      h.span(`${name}${fill}`),
      readOnly ? h.span("Read-only") : null,
      h.span("Mounted volume"),
    ],
  });
};
