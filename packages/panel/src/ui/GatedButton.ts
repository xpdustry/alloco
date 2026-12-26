import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button as KitButton, Tooltip } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { ButtonShape } from "./Button.ts";
import { cn } from "./cn.ts";
import { Icon, IconName, Spinner } from "./Icons.ts";
import { TOOLTIP } from "./popupLook.ts";

const GatedButtonMessage = UiSchema.TaggedEnum({
  Pressed: {},
  RequestedOpen: { open: Schema.Boolean },
});

const GatedButtonEvents = UiSchema.TaggedEnum({ Pressed: {} });

interface LabelParts {
  readonly label: string;
  readonly rest?: string;
  readonly labelClass?: string;
}

const Label = <M>(h: Html.H<M>, { label, rest, labelClass }: LabelParts) =>
  rest === undefined && labelClass === undefined
    ? label
    : h.span
        .class(labelClass ?? "")
        .children(
          label,
          rest === undefined ? null : h.span.class("@max-md/group:sr-only").children(` ${rest}`),
        );

export const GatedButton = Html.component({
  name: "GatedButton",
  props: Schema.Struct({
    label: Schema.String,
    /** The accessible name where the label alone is unclear. */
    name: Schema.optionalKey(Schema.String),
    rest: Schema.optionalKey(Schema.String),
    icon: Schema.optionalKey(IconName),
    iconClass: Schema.optionalKey(Schema.String),
    compact: Schema.optionalKey(Schema.Boolean),
    variant: Schema.optionalKey(
      Schema.Literals(["default", "brand", "outline", "ghost", "destructive"]),
    ),
    size: Schema.optionalKey(
      Schema.Literals([
        "default",
        "sm",
        "toolbar",
        "toolbar-icon",
        "icon",
        "icon-sm",
        "icon-xs",
        "xs",
      ]),
    ),
    quiet: Schema.optionalKey(Schema.Boolean),
    className: Schema.optionalKey(Schema.String),
    labelClass: Schema.optionalKey(Schema.String),
    /** Shown on hover while the button works. */
    tip: Schema.optionalKey(Schema.String),
    shortcut: Schema.optionalKey(Schema.String),
    reveals: Schema.optionalKey(Schema.Boolean),
    /** Set for a button that opens a dialog. */
    opensDialog: Schema.optionalKey(Schema.Boolean),
    gate: Gate,
    loading: Schema.optionalKey(Schema.Boolean),
    disabled: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: GatedButtonMessage,
  events: GatedButtonEvents,
}).make({
  init: () => ({ open: false }),
  update: {
    Pressed: ($) =>
      $.props.gate.allowed && $.props.loading !== true
        ? $.emit(GatedButtonEvents.Pressed())
        : $.model,
    RequestedOpen: ($, { open }) => $.evolve({ open }),
  },
  view: (h, { open }) => {
    const { label, icon, compact = false, gate, loading = false, disabled = false } = h.props;
    const { reason } = gate;
    const tip = reason ?? h.props.tip ?? (compact ? label : null);
    return Tooltip(h, {
      props: { open: open && tip !== null, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => GatedButtonMessage.RequestedOpen({ open: true }),
        RequestedClose: () => GatedButtonMessage.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          KitButton(h, {
            element: tooltip
              .trigger(
                ButtonShape(h, {
                  variant: h.props.variant ?? "outline",
                  size: h.props.size ?? (compact ? "icon" : "default"),
                  className: cn(
                    h.props.quiet === true &&
                      "ends-row text-muted-foreground hover:text-destructive",
                    reason !== null && "aria-disabled:pointer-events-auto",
                    h.props.className,
                  ),
                }),
              )
              .attrs({
                "data-reveals": h.props.reveals === true ? "" : undefined,
                "aria-label": h.props.name ?? (compact ? label : undefined),
                "aria-haspopup": h.props.opensDialog === true ? "dialog" : undefined,
                "aria-keyshortcuts": h.props.shortcut,
                "aria-busy": loading ? "true" : undefined,
                "aria-describedby": reason === null ? undefined : h.id("reason"),
              }),
            props: {
              type: "button",
              disabled: disabled || loading || !gate.allowed,
              focusableWhenDisabled: loading || reason !== null,
            },
            onPress: GatedButtonMessage.Pressed(),
          }).children(
            icon === undefined
              ? null
              : Icon(h, icon, cn(loading && "animate-grace-out", h.props.iconClass)),
            compact ? null : Label(h, h.props),
            loading ? Spinner(h, "pointer-events-none absolute inset-0 m-auto") : null,
          ),
          reason === null ? null : h.span.id(h.id("reason")).attr("hidden", "").children(reason),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(tooltip.popup(h.div.class(TOOLTIP.popup)).children(tip)),
        ),
    });
  },
});
