import { ApprovedDomains, type Catalog, type Gateway } from "@alloco/contract";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { RowMenu } from "../account/shared/RowMenu.ts";
import { Badge } from "../ui/Badge.ts";
import { PlainButton } from "../ui/Button.ts";
import { cn } from "../ui/cn.ts";
import { CopyValue } from "../ui/CopyValue.ts";
import { UnfoldArrivals } from "../ui/Disclosure.ts";
import { Folding } from "../ui/Fold.ts";
import { Hint } from "../ui/Hint.ts";
import { Icon } from "../ui/Icons.ts";
import { AddressLine } from "./AddressLine.ts";
import { NETWORK_CELL, NETWORK_ROW } from "./networkTable.ts";
import type { Address } from "./unitAddresses.ts";
import {
  certificateState,
  directAddress,
  domainFacts,
  domainNotice,
  portsOfDomain,
} from "./unitDomainViews.ts";
import type { Right } from "./unitRights.ts";

type Domain = Gateway.Domain;

const PLAIN = { port: null, protocol: null, certificate: null, redirects: false, primary: false };

const PRIMARY_HINT =
  "On the next start, ALLOCO_DOMAIN uses this hostname. Only an exact HTTP domain provides ALLOCO_URL.";

const LOSES_URL =
  "This removes the built-in ALLOCO_URL. Managed files that need it can block the next start.";

const CELL = cn(NETWORK_CELL, "@max-4xl:h-auto @max-4xl:px-0! @max-4xl:py-0");

const addressOf = (domain: Domain, hostPort: number | null): Address =>
  hostPort === null
    ? {
        ...PLAIN,
        kind: "domain",
        text: domain.hostname,
        certificate: domain.kind === "http" ? certificateState(domain) : null,
        redirects: domain.kind === "http" && domain.redirect !== null,
      }
    : { ...PLAIN, kind: "port", text: directAddress(domain.hostname, hostPort) };

const Destination = <M>(
  h: Html.H<M>,
  unit: Pick<Catalog.Unit, "name">,
  domain: Domain,
  ports: ReadonlyArray<Catalog.UnitPort>,
) => {
  if (domain.kind === "http" && domain.redirect !== null)
    return h.div.class("flex items-center gap-2").children(
      Icon(h, "redirect", "size-3.5 shrink-0 text-muted-foreground"),
      Badge(h, { variant: "outline" }).children(`${domain.redirect.status}`),
      CopyValue(h, {
        key: `${domain.id}-redirect`,
        props: { text: domain.redirect.to, what: "Redirect URL", long: "unfold" },
      }),
    );
  const targets = portsOfDomain(domain, ports);
  if (targets.length === 0)
    return h.span.class("text-muted-foreground").children("Port unavailable");
  const inside = new Map(targets.map((port) => [port.containerPort, port]));
  const paths = domain.kind === "http" ? domain.routes.length : 0;
  return h.div.class("flex flex-col gap-1").children(
    [...inside.values()].map((port) =>
      h.div
        .key(port.id)
        .class("flex items-center gap-2")
        .children(
          Icon(h, "arrowRight", "size-3.5 shrink-0 text-muted-foreground phone:hidden"),
          AddressLine(
            h,
            { ...PLAIN, kind: "inside", text: `${unit.name}:${port.containerPort}` },
            { key: `${domain.id}-${port.id}` },
          ),
          inside.size > 1
            ? h.span.class("text-muted-foreground").children(port.protocol.toUpperCase())
            : null,
          paths > 0
            ? h.span
                .class("shrink-0 text-muted-foreground")
                .children(`+${paths} ${paths === 1 ? "path" : "paths"}`)
            : null,
        ),
    ),
  );
};

const Status = <M>(h: Html.H<M>, facts: ReturnType<typeof domainFacts>, waiting: boolean) => {
  const { certificate, records } = facts;
  return [
    h.td
      .class(CELL, "@max-4xl:order-3")
      .children(
        typeof certificate === "string"
          ? h.span(certificate)
          : Badge(h, { variant: certificate.variant }).children(
              Icon(h, "lock", "size-3"),
              waiting ? null : h.span.class("@4xl:sr-only").children("TLS "),
              certificate.label,
            ),
      ),
    h.td
      .class(CELL, "@max-4xl:order-3")
      .children(
        h.div
          .class("flex flex-wrap items-center gap-x-1.5 gap-y-0.5")
          .children(
            records === null
              ? h.span.children("Manual", h.span.class("@4xl:sr-only").children(" DNS"))
              : h.span
                  .class(
                    "inline-flex items-center gap-1.5",
                    records.variant === "destructive" && "text-destructive-foreground",
                    records.variant === "warning" && "text-warning",
                  )
                  .children(
                    h.span
                      .class(
                        "size-1.5 rounded-full",
                        records.variant === "success" ? "bg-success" : "bg-current",
                      )
                      .attr("aria-hidden", "true"),
                    h.span.children(h.span.class("@4xl:sr-only").children("DNS "), records.label),
                  ),
            facts.proxied ? h.span.class("text-muted-foreground").children("Proxied") : null,
          ),
      ),
    h.td.class(CELL, "text-muted-foreground @max-4xl:order-3").children(facts.access),
  ];
};

/** A domain with its state, and its DNS records and checks folded under it. */
export const DomainRow = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly unit: Pick<Catalog.Unit, "name">;
    readonly domain: Domain;
    readonly domains: ReadonlyArray<Domain>;
    readonly ports: ReadonlyArray<Catalog.UnitPort>;
    readonly right: Right;
    readonly editable: boolean;
    readonly open: boolean;
    readonly busy: boolean;
    readonly details: C;
    readonly onToggle: (open: boolean) => M;
    readonly onPick: (action: "primary" | "edit" | "release") => M;
  },
) => {
  const { unit, domain, domains, ports, right, open, busy, onToggle, onPick } = options;
  const facts = domainFacts(domain, ports);
  const notice = domainNotice(domain);
  const hostPort =
    domain.kind === "direct" ? (portsOfDomain(domain, ports)[0]?.hostPort ?? null) : null;
  const choosable = domains.length > 1;
  const losesUrl =
    domain.kind === "direct" &&
    domains.some(
      ({ kind, primary, hostname }) =>
        primary && kind === "http" && !ApprovedDomains.isWildcard(hostname),
    );
  const locked = {
    disabled: busy || !right.allowed,
    ...(right.missing === null ? {} : { note: right.missing }),
  };
  const failed =
    (typeof facts.certificate !== "string" && facts.certificate.variant === "destructive") ||
    facts.records?.variant === "destructive";
  return Folding(h, {
    key: domain.id,
    open,
    onToggle,
    view: (fold) => {
      const panel = fold.panel(h.div.attr("data-slot", "disclosure-panel"));
      return fold
        .root(
          h.tbody.class(
            "border-b border-border/60 last:border-b-0 @max-4xl:block [&>tr]:border-b-0",
          ),
        )
        .children(
          h.tr
            .class(
              NETWORK_ROW,
              "group/row relative select-none @max-4xl:flex @max-4xl:flex-wrap @max-4xl:items-center @max-4xl:gap-x-3 @max-4xl:gap-y-1.5 @max-4xl:py-1.5 @max-4xl:pr-4 @max-4xl:pl-4 pointer-coarse:@max-4xl:gap-y-3 @max-4xl:[&>td]:h-auto @max-4xl:[&>td]:px-0 @max-4xl:[&>td]:py-0",
              notice === null && !open ? "@max-4xl:pb-3" : "@max-4xl:pb-1.5",
            )
            .children(
              h.td
                .class(
                  CELL,
                  "h-11 @max-4xl:order-1 @max-4xl:min-w-0 @max-4xl:flex-1 @max-4xl:basis-beside-actions",
                )
                .children(
                  h.div
                    .class("flex min-w-0 items-center gap-2 @max-4xl:flex-wrap @max-4xl:gap-y-0")
                    .children(
                      AddressLine(h, addressOf(domain, hostPort), {
                        key: `${domain.id}-hostname`,
                        className: "min-w-0",
                      }),
                      choosable && domain.primary
                        ? Hint(h, {
                            key: `${domain.id}-primary`,
                            props: {
                              text: PRIMARY_HINT,
                              label: "Primary",
                              look: "relative z-10 inline-flex h-5 shrink-0 cursor-help items-center gap-1 rounded-sm border px-1.25 text-xs font-medium focus-ring [&_svg]:size-3 [&_svg]:fill-current",
                            },
                            slots: { content: [Icon(h, "star"), "Primary"] },
                          })
                        : null,
                    ),
                ),
              h.td
                .class(CELL, "py-1 @max-4xl:order-3 @max-4xl:max-w-full @max-4xl:min-w-0")
                .children(Destination(h, unit, domain, ports)),
              ...Status(h, facts, domain.kind === "http" && domain.acmeState === "waiting_for_dns"),
              h.td.class(CELL, "@max-4xl:order-2 @max-4xl:shrink-0").children(
                h.div.class("flex min-h-11 items-center justify-end gap-1").children(
                  fold
                    .trigger(
                      PlainButton(h).class(
                        "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center text-muted-foreground outline-none group-hover/row:text-foreground after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
                      ),
                    )
                    .attr("aria-label", `Details for ${domain.hostname}`)
                    .children(
                      Icon(
                        h,
                        "chevronDown",
                        cn(
                          "size-4 transition-transform duration-200 ease-panel motion-reduce:transition-none",
                          open && "rotate-180",
                        ),
                      ),
                    ),
                  h.div.class("relative z-10").children(
                    RowMenu(h, {
                      key: `${domain.id}-menu`,
                      label: `Actions for ${domain.hostname}`,
                      toolbar: true,
                      entries: [
                        ...(choosable &&
                        !domain.primary &&
                        !ApprovedDomains.isWildcard(domain.hostname)
                          ? [
                              {
                                value: "primary",
                                label: "Make primary",
                                icon: "star",
                                ...(losesUrl ? { note: LOSES_URL } : {}),
                                ...locked,
                              } as const,
                            ]
                          : []),
                        ...(options.editable
                          ? [
                              {
                                value: "edit",
                                label: "Edit domain…",
                                icon: "edit",
                                ...locked,
                              } as const,
                            ]
                          : []),
                        {
                          value: "release",
                          label: "Release domain…",
                          icon: "trash",
                          danger: true,
                          ...locked,
                        },
                      ],
                      onPick: (value) =>
                        onPick(
                          value === "primary" ? "primary" : value === "edit" ? "edit" : "release",
                        ),
                    }),
                  ),
                ),
              ),
            ),
          notice === null
            ? null
            : h.tr.class("@max-4xl:block").children(
                h.td
                  .class(
                    "cell-inset pb-3 text-xs @max-4xl:block @4xl:pt-2 pointer-coarse:h-11 phone:px-4",
                  )
                  .attr("colspan", "6")
                  .children(
                    // oxlint-disable-next-line alloco/panel-surface -- it opens the same panel as the chevron, which owns the disclosure.
                    PlainButton(h)
                      .class(
                        "touch-target flex min-h-6 w-full items-start gap-1.5 rounded-sm text-left focus-ring hover:underline pointer-coarse:min-h-11 pointer-coarse:py-2",
                        failed ? "text-destructive-foreground" : "text-warning",
                      )
                      .attrs({
                        "aria-expanded": `${open}`,
                        "data-slot": "domain-notice",
                      })
                      .on("click", onToggle(!open))
                      .children(
                        Icon(h, "alert", "mt-0.5 size-3.5 shrink-0"),
                        h.span.class(open ? "wrap-anywhere" : "line-clamp-1").children(notice),
                      ),
                  ),
              ),
          panel === undefined || panel === null
            ? null
            : h.tr.class("@max-4xl:block").children(
                h.td
                  .class("cell-inset text-xs @max-4xl:block phone:px-4")
                  .attr("colspan", "6")
                  .children(
                    panel.children(
                      h.div(
                        h.div
                          .class("flow-root")
                          .attr("data-slot", "fold")
                          .onMount(UnfoldArrivals({ as: "fold" }))
                          .children(
                            h.div
                              .class("pb-3", notice === null && "@4xl:pt-2")
                              .children(options.details),
                          ),
                      ),
                    ),
                  ),
              ),
        );
    },
  });
};
