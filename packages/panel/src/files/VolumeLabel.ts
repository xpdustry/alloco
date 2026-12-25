import { Bytes, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip } from "effect/ui/kit";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetVolumeUsage } from "../api/sharedQueries.ts";
import { PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { TOOLTIP } from "../ui/tooltipLook.ts";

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

const VolumeLabelMessage = UiSchema.TaggedEnum({
  Pressed: {},
  RequestedOpen: { open: Schema.Boolean },
});

const VolumeLabelEvents = UiSchema.TaggedEnum({ Pressed: {} });

/** The volume behind a root of the file tree, and how full it is. */
export const VolumeLabel = Html.component({
  name: "VolumeLabel",
  props: Schema.Struct({
    volumeId: Ids.VolumeId,
    name: Schema.String,
    readOnly: Schema.Boolean,
    readsUsage: Schema.Boolean,
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: VolumeLabelMessage,
  events: VolumeLabelEvents,
  queries: {
    usage: {
      query: GetVolumeUsage,
      args: ({ props }) =>
        props.readsUsage ? { params: { volumeId: props.volumeId } } : undefined,
    },
  },
}).make({
  init: () => ({ open: false }),
  update: {
    Pressed: ($) => $.evolve({ open: false }).emit(VolumeLabelEvents.Pressed()),
    RequestedOpen: ($, { open }) => $.evolve({ open }),
  },
  view: (h, { open }) => {
    const { name, readOnly } = h.props;
    const usage = retainedQueryValue(h.queries.usage)?.usage;
    const measured = usage !== undefined && usage.unmeasured === undefined ? usage : null;
    const fill =
      usage === undefined
        ? ""
        : measured === null
          ? ", can't measure"
          : `, ${Bytes.format(measured.bytesUsed)} of ${Bytes.format(measured.capBytes)}`;
    return Tooltip(h, {
      props: { open, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => VolumeLabelMessage.RequestedOpen({ open: true }),
        RequestedClose: () => VolumeLabelMessage.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          tooltip
            .trigger(
              PlainButton(h).class(
                "flex min-w-0 shrink items-center gap-1.5 text-muted-foreground",
              ),
            )
            .attrs({ tabindex: "-1", "aria-hidden": "true" })
            .on("click", VolumeLabelMessage.Pressed())
            .children(
              readOnly ? Icon(h, "lock", "size-3 shrink-0") : null,
              h.span.class("min-w-0 truncate font-mono text-2xs").children(name),
              measured === null ? null : Ring(h, measured.bytesUsed / measured.capBytes),
            ),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(
              tooltip
                .popup(h.div.class(TOOLTIP.popup, "flex flex-col items-start"))
                .children(
                  h.span(`${name}${fill}`),
                  readOnly ? h.span("Read-only") : null,
                  h.span("Mounted volume"),
                ),
            ),
        ),
    });
  },
});
