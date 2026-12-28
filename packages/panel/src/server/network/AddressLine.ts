import type { Html } from "effect/ui/html";

import { Badge } from "../../ui/Badge.ts";
import { cn } from "../../ui/cn.ts";
import { CopyValue } from "../../ui/CopyValue.ts";
import { type Address, addressStatus } from "./unitAddresses.ts";

const WORDS = {
  domain: "public domain",
  port: "public port",
  inside: "private to project",
} as const;

const iconTone = ({ kind, certificate }: Address) => {
  if (kind === "inside") return "text-muted-foreground";
  if (kind === "port") return "text-addr-port";
  if (certificate === "failed") return "text-destructive-foreground";
  return certificate === "pending" || certificate === "waiting_for_dns"
    ? "text-muted-foreground/65"
    : "text-addr-domain";
};

export const AddressLine = <M>(
  h: Html.H<M>,
  address: Address,
  options: { readonly key: string; readonly className?: string },
) =>
  h.span
    .key(options.key)
    .class(cn("flex min-w-0 copy-tight", options.className))
    .children(
      CopyValue(h, {
        key: `${options.key}-address`,
        props: {
          text: address.text,
          what: "Address",
          label: `Copy ${address.text}, ${WORDS[address.kind]}`,
          note: addressStatus(address),
          icon: { name: address.kind === "inside" ? "lock" : "globe", look: iconTone(address) },
          keepsPort: address.kind !== "domain",
          ...(address.kind === "inside" ? { look: "text-muted-foreground" } : {}),
        },
      }),
    );

export const Reach = <M>(h: Html.H<M>, address: Address) => {
  if (address.kind === "port") return Badge(h, { variant: "outline" }).children("Public port");
  if (address.kind === "inside")
    return Badge(h, {
      variant: "outline",
      className: "border-dashed text-muted-foreground",
    }).children("Internal");
  if (address.certificate === "failed")
    return Badge(h, { variant: "destructive" }).children("Certificate failed");
  if (address.certificate === "waiting_for_dns")
    return Badge(h, { variant: "warning" }).children("Waiting for DNS");
  if (address.redirects) return Badge(h, { variant: "outline" }).children("Redirect");
  return address.certificate === "pending"
    ? Badge(h, { variant: "info" }).children("Certificate pending")
    : Badge(h, { variant: "success" }).children("HTTPS");
};

/** Ports and Domains share their first width, so their second columns start on one line. */
export const ADDRESS_COLUMN = "w-2/5 @2xl:w-80 @4xl:w-3/10";

export const NETWORK_ROW =
  "border-b border-border/60 last:border-b-0 hover:bg-accent/40 motion-safe:transition-colors";

export const NETWORK_CELL = "h-10 cell-inset align-middle wrap-anywhere pointer-coarse:h-11";
