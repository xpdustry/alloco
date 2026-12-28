import { Access } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { PermissionOutline } from "../access/PermissionOutline.ts";
import { buttonLook, PlainButton, ROUND } from "../ui/Button.ts";
import { Icon } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../ui/InfoPopover.ts";

export const NodeAccess = <M>(
  h: Html.H<M>,
  options: { readonly held: (typeof Access.Me.Type)["node"]; readonly round?: boolean },
) => {
  const { held, round = false } = options;
  return InfoPopover(h, {
    key: "node-access",
    props: { align: "end" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h).class(round ? ROUND : buttonLook()) })
          .attr("aria-label", "Node access")
          .children(Icon(h, "shieldCheck"), round ? null : "Node access"),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover
              .popup(h.div.class(INFO_POPUP.panel, "px-3 py-1"))
              .attr("data-slot", "popover-content")
              .children(
                popover
                  .title(h.h2.class("border-b py-2 text-sm font-medium"))
                  .children("Node-wide permissions"),
                held.length === 0
                  ? h.p
                      .class("py-3 text-sm text-muted-foreground")
                      .children("Nothing on the node itself.")
                  : h.div.class("py-2").children(
                      PermissionOutline(h, {
                        key: "outline",
                        props: {
                          label: "Node-wide permissions",
                          held,
                          listed: held,
                          editable: false,
                          flush: true,
                        },
                      }),
                    ),
              ),
          ),
        ),
      ),
  });
};
