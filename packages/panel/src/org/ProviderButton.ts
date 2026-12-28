import type { Gateway } from "@alloco/contract";
import type { Html } from "effect/ui/html";
import { Button as KitButton } from "effect/ui/kit";

import type { Gate } from "../api/accessGates.ts";
import { buttonLook, PlainButton } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { TooltipBox } from "../ui/Tooltip.ts";
import { BrandIcon } from "./BrandIcon.ts";
import { INTEGRATION_PROVIDERS } from "./integrationCopy.ts";

export const ProviderButton = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly kind: Gateway.IntegrationKind;
    readonly gate: Gate;
    readonly state: { readonly label: string; readonly warn: boolean } | null;
    readonly onPress: M;
  },
) => {
  const { key, kind, gate, state, onPress } = options;
  const provider = INTEGRATION_PROVIDERS.find((each) => each.kind === kind);
  if (provider === undefined) return h.span;
  const { name, brand, icon, purpose } = provider;
  const about = [gate.reason, state?.label].filter((each) => typeof each === "string");
  const aboutId = h.id(`provider-about-${key}`);
  return TooltipBox(h, {
    key,
    text: gate.reason ?? purpose,
    trigger: (tooltip) => [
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
          .attrs({ "aria-label": `Add ${name}`, "aria-describedby": aboutId }),
        props: {
          type: "button",
          disabled: !gate.allowed,
          focusableWhenDisabled: gate.reason !== null,
        },
        onPress,
      }).children(
        brand === null ? Icon(h, icon) : BrandIcon(h, brand),
        name,
        state?.warn === true ? Icon(h, "alert", "ml-auto text-warning-foreground") : null,
      ),
    ],
    after: [h.span.id(aboutId).attr("hidden", "").children(about.join(". "))],
  });
};
