import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button as KitButton, Tooltip } from "effect/ui/kit";

import { ButtonShape } from "./Button.ts";
import { cn } from "./cn.ts";
import { Icon, IconName } from "./Icons.ts";
import { TOOLTIP } from "./tooltipLook.ts";

const Message = UiSchema.TaggedEnum({
  Pressed: { clickCount: Schema.Finite },
  RequestedOpen: { open: Schema.Boolean },
});

const Events = UiSchema.TaggedEnum({ Pressed: { clickCount: Schema.Finite } });

export const ToolbarToggle = Html.component({
  name: "ToolbarToggle",
  props: Schema.Struct({
    label: Schema.String,
    tip: Schema.optionalKey(Schema.String),
    icon: IconName,
    iconClass: Schema.optionalKey(Schema.String),
    outline: Schema.optionalKey(Schema.Boolean),
    pressed: Schema.optionalKey(Schema.Boolean),
    disabled: Schema.optionalKey(Schema.Boolean),
    busy: Schema.optionalKey(Schema.Boolean),
    className: Schema.optionalKey(Schema.String),
    /** Smaller than the controls of a toolbar, as `className` says. */
    small: Schema.optionalKey(Schema.Boolean),
    /** Shown beside the icon, such as a count. */
    detail: Schema.optionalKey(Schema.String),
    attrs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  /** `null` before its tip first opens, which on a touchscreen it never does. */
  model: Schema.Struct({ open: Schema.NullOr(Schema.Boolean) }),
  message: Message,
  events: Events,
}).make({
  init: () => ({ open: null }),
  update: {
    Pressed: ($, { clickCount }) => $.emit(Events.Pressed({ clickCount })),
    RequestedOpen: ($, { open }) => $.evolve({ open }),
  },
  view: (h, { open }) => {
    const {
      label,
      tip,
      icon,
      iconClass,
      pressed,
      disabled = false,
      busy,
      className,
      detail,
      small,
    } = h.props;
    return Tooltip(h, {
      props: { open: open === true, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => Message.RequestedOpen({ open: true }),
        RequestedClose: () => Message.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          KitButton(h, {
            element: tooltip
              .trigger(
                ButtonShape(h, {
                  variant: h.props.outline === true ? "outline" : "ghost",
                  size: "toolbar-icon",
                  className: cn(className),
                }),
              )
              .attrs({
                ...h.props.attrs,
                ...(small === true ? { "data-compact-control": undefined } : {}),
                "aria-label": label,
                "aria-pressed": pressed === undefined ? undefined : pressed ? "true" : "false",
                "aria-busy": busy === true ? "true" : undefined,
              })
              .on("click", ({ clickCount }) => Message.Pressed({ clickCount })),
            props: { type: "button", disabled },
          }).children(Icon(h, icon, iconClass), detail ?? null),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(
              tooltip
                .popup(h.div.class(TOOLTIP.popup))
                .children(open === null ? null : (tip ?? label)),
            ),
        ),
    });
  },
});
