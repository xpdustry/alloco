import type { Html } from "effect/ui/html";

import { PlainButton } from "../../ui/Button.ts";
import { Icon } from "../../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER, InfoPopover } from "../../ui/InfoPopover.ts";
import { AddressLine } from "./AddressLine.ts";
import type { Address } from "./unitAddresses.ts";
import { ACCESS_HINTS } from "./unitDomainViews.ts";

const AccessHint = <M>(h: Html.H<M>, key: string, access: keyof typeof ACCESS_HINTS) =>
  InfoPopover(h, {
    key: `${key}-access`,
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h), openOnHover: true, delay: 250 })
          .class(
            "touch-target min-h-6 cursor-help rounded-sm text-muted-foreground underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 focus-ring pointer-coarse:min-h-11",
          )
          .attrs({ "aria-description": ACCESS_HINTS[access] })
          .children(access),
        popover
          .portal(h.div)
          ?.children(
            popover
              .positioner(h.div.class(INFO_POSITIONER))
              .children(popover.popup(h.div.class(INFO_POPUP.note)).children(ACCESS_HINTS[access])),
          ),
      ),
  });

const LinkedAddresses = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly port: string;
    readonly addresses: ReadonlyArray<Address>;
    readonly globe: boolean;
  },
) =>
  InfoPopover(h, {
    key: `${options.key}-linked`,
    props: { align: "start" },
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: PlainButton(h) })
          .class(
            "touch-target flex min-h-6 shrink-0 items-center gap-1.5 rounded-sm text-xs text-addr-domain focus-ring hover:underline pointer-coarse:min-h-11",
          )
          .attrs({ "aria-description": "Public access" })
          .children(
            options.globe ? Icon(h, "globe", "size-3.5") : null,
            `${options.addresses.length} addresses`,
            Icon(h, "chevronDown", "size-3"),
          ),
        popover.portal(h.div)?.children(
          popover.positioner(h.div.class(INFO_POSITIONER)).children(
            popover.popup(h.div.class(INFO_POPUP.panel, "gap-2")).children(
              h.h3.class("text-xs font-medium").children(`Domains on ${options.port}`),
              options.addresses.map((address) =>
                AddressLine(h, address, { key: `${options.key}-${address.text}` }),
              ),
            ),
          ),
        ),
      ),
  });

/** How a port is reached from outside its project. */
export const PortAccess = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly port: string;
    readonly access: keyof typeof ACCESS_HINTS;
    readonly published: Address | null;
    readonly linked: ReadonlyArray<Address>;
  },
) => {
  const { key, published, linked } = options;
  const [only] = linked;
  if (options.access !== "Public" || (published === null && only === undefined))
    return AccessHint(h, key, options.access);
  return h.div.class("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1").children(
    published === null
      ? null
      : published.text.startsWith(":")
        ? h.span
            .class("inline-flex items-center gap-1.5 font-mono")
            .children(
              Icon(h, "globe", "size-3.5 text-addr-port"),
              h.span.class("sr-only").children("Public port"),
              published.text,
            )
        : AddressLine(h, published, { key: `${key}-published` }),
    only === undefined
      ? null
      : linked.length === 1
        ? AddressLine(h, only, { key: `${key}-domain` })
        : LinkedAddresses(h, {
            key,
            port: options.port,
            addresses: linked,
            globe: published === null,
          }),
  );
};
