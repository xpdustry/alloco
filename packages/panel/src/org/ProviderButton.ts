import { Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button as KitButton, Tooltip } from "effect/ui/kit";

import { Gate } from "../account/shared/accessGates.ts";
import { buttonLook, PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { TOOLTIP } from "../ui/tooltipLook.ts";
import { BrandIcon } from "./BrandIcon.ts";
import { INTEGRATION_PROVIDERS } from "./integrationCopy.ts";

const ProviderButtonMessage = UiSchema.TaggedEnum({
  Pressed: {},
  RequestedOpen: { open: Schema.Boolean },
});
const Message = ProviderButtonMessage;

const Events = UiSchema.TaggedEnum({ Pressed: {} });

export const ProviderButton = Html.component({
  name: "ProviderButton",
  props: Schema.Struct({
    kind: Gateway.IntegrationKind,
    gate: Gate,
    state: Schema.NullOr(Schema.Struct({ label: Schema.String, warn: Schema.Boolean })),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message,
  events: Events,
}).make({
  init: () => ({ open: false }),
  update: {
    Pressed: ($) => ($.props.gate.allowed ? $.emit(Events.Pressed()) : $.model),
    RequestedOpen: ($, { open }) => $.evolve({ open }),
  },
  view: (h, { open }) => {
    const { kind, gate, state } = h.props;
    const provider = INTEGRATION_PROVIDERS.find((each) => each.kind === kind);
    if (provider === undefined) return h.span;
    const { name, brand, icon, purpose } = provider;
    const about = [gate.reason, state?.label].filter((each) => typeof each === "string");
    return Tooltip(h, {
      props: { open, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => Message.RequestedOpen({ open: true }),
        RequestedClose: () => Message.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          KitButton(h, {
            element: tooltip
              .trigger(
                PlainButton(h).class(
                  buttonLook({
                    size: "sm",
                    className:
                      "w-full justify-start @2xl:w-auto aria-disabled:pointer-events-auto [&_svg]:size-4",
                  }),
                ),
              )
              .attrs({ "aria-label": `Add ${name}`, "aria-describedby": h.id("about") }),
            props: {
              type: "button",
              disabled: !gate.allowed,
              focusableWhenDisabled: gate.reason !== null,
            },
            onPress: Message.Pressed(),
          }).children(
            brand === null ? Icon(h, icon) : BrandIcon(h, brand),
            name,
            state?.warn === true ? Icon(h, "alert", "ml-auto text-warning-foreground") : null,
          ),
          h.span.id(h.id("about")).attr("hidden", "").children(about.join(". ")),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(tooltip.popup(h.div.class(TOOLTIP.popup)).children(gate.reason ?? purpose)),
        ),
    });
  },
});
