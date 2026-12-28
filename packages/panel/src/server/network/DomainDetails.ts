import type { Gateway } from "@alloco/contract";
import type * as DateTime from "effect/DateTime";
import type { Html } from "effect/ui/html";

import type { Gate } from "../../api/accessGates.ts";
import { Badge } from "../../ui/Badge.ts";
import { Button } from "../../ui/Button.ts";
import { InlineCallout } from "../../ui/Callout.ts";
import { CopyValue } from "../../ui/CopyValue.ts";
import { GatedButton } from "../../ui/GatedButton.ts";
import { Icon } from "../../ui/Icons.ts";
import { RelativeTime } from "../../ui/RelativeTime.ts";
import { UnitDnsRecords } from "./DnsRecords.ts";
import {
  answeringResolver,
  domainDiagnostics,
  domainWarnings,
  verificationWords,
} from "./unitDomainDiagnostics.ts";
import { addressRecords, domainRecords } from "./unitDomainDraft.ts";
import { domainNotice, isDnsTroubled } from "./unitDomainViews.ts";

const NO_ADDRESS =
  "This node has no public address to point a record at. Ask the node's admin to set one.";

const CHECK_CELL = "py-1.5 pr-2 wrap-anywhere @max-xl:col-span-2 @max-xl:pr-0";

const CheckedRecords = <M>(
  h: Html.H<M>,
  domain: Gateway.HttpDomain,
  last: Gateway.DomainLastCheck,
) => {
  const heading = (text: string, className?: string) =>
    h.th.class("py-1 font-normal", className).attr("scope", "col").children(text);
  const narrow = (text: string) =>
    h.span.class("mr-2 text-muted-foreground @xl:hidden").children(text);
  return h.table.class("w-full table-fixed text-xs @max-xl:block @max-xl:[&>tbody]:block").children(
    h.thead
      .class("text-left text-muted-foreground @max-xl:sr-only")
      .children(
        h.tr(
          heading("Type", "w-14"),
          heading("Name"),
          heading("Expected"),
          heading("Found"),
          heading("Result", "w-24 text-right"),
        ),
      ),
    h.tbody.children(
      domainDiagnostics(last).map(({ key, type, name, expected, found, result }) =>
        h.tr
          .key(key)
          .class(
            "border-t border-border/60 @max-xl:grid @max-xl:grid-cols-label-value @max-xl:items-center @max-xl:py-1 @max-xl:[&>td]:py-0.5",
          )
          .children(
            h.td.class("py-1.5 font-mono text-muted-foreground").children(type),
            h.td.class(CHECK_CELL).children(
              narrow("Name"),
              CopyValue(h, {
                key: `${domain.id}-check-${key}`,
                props: { text: name, what: "DNS name", long: "unfold" },
              }),
            ),
            h.td
              .class(CHECK_CELL)
              .children(narrow("Expected"), h.span.class("font-mono").children(expected)),
            h.td
              .class(CHECK_CELL)
              .children(narrow("Found"), h.span.class("font-mono").children(found)),
            h.td
              .class("py-1.5 text-right @max-xl:col-start-2 @max-xl:row-start-1")
              .children(Badge(h, { variant: result.variant }).children(result.label)),
          ),
      ),
    ),
  );
};

const Since = <M>(h: Html.H<M>, key: string, words: string, at: DateTime.Utc) =>
  h.span.children(`${words} `, RelativeTime(h, { key, props: { at } }));

interface Checks<M> {
  readonly busy: boolean;
  readonly checking: boolean;
  readonly right: Gate;
  readonly maySkip: boolean;
  readonly onCheck: M;
  readonly onSkip: M;
}

const DnsChecks = <M>(h: Html.H<M>, domain: Gateway.HttpDomain, options: Checks<M>) => {
  const { verification, lastCheck } = domain;
  const isVerified = verification.verifiedAt !== null;
  const method = isVerified ? verificationWords(verification) : null;
  const resolver = lastCheck === null ? null : answeringResolver(lastCheck);
  const warnings = lastCheck === null ? [] : domainWarnings(lastCheck);
  return h.div
    .key("checks")
    .class("flex flex-col gap-2")
    .children(
      h.div
        .class("flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground")
        .children(
          Badge(h, { variant: isVerified ? "success" : "warning" }).children(
            isVerified ? "Verified" : "Not verified",
          ),
          method === null ? null : h.span(method),
          lastCheck === null
            ? h.span("Not checked yet")
            : Since(h, `${domain.id}-checked`, "Checked", lastCheck.checkedAt),
          resolver === null
            ? null
            : h.span("Resolver ", h.span.class("font-mono").children(resolver)),
          h.span.class("ml-auto flex gap-1").children(
            GatedButton(h, {
              key: `${domain.id}-check`,
              props: {
                label: "Check again",
                icon: "restart",
                size: "xs",
                gate: options.right,
                disabled: options.busy,
                loading: options.checking,
              },
              onEmit: { Pressed: () => options.onCheck },
            }),
          ),
        ),
      ...warnings.map((text) => InlineCallout(h, { tone: "warning", text }).key(text)),
      // Once a domain is verified, the summary only repeats the warnings.
      lastCheck === null || (isVerified && warnings.length > 0)
        ? null
        : h.p.class("text-xs break-words text-muted-foreground").children(lastCheck.summary),
      lastCheck === null || lastCheck.checks.length === 0
        ? null
        : CheckedRecords(h, domain, lastCheck),
      isVerified || !domain.provisionDns
        ? null
        : h.div
            .class("flex flex-col gap-1")
            .children(
              h.p.class("text-xs font-medium").children("TXT record to add at your DNS provider"),
              UnitDnsRecords(h, `${domain.id}-proof`, [
                { type: "TXT", name: verification.name, value: verification.value },
              ]),
            ),
      !isVerified && options.maySkip
        ? Button(h, {
            size: "sm",
            variant: "ghost",
            className: "self-end",
            disabled: options.busy,
            onPress: options.onSkip,
            children: ["Skip verification…"],
          })
        : null,
    );
};

const CertificateFacts = <M>(h: Html.H<M>, domain: Gateway.HttpDomain) => {
  const { certificate, dnsWarning } = domain;
  const { issuer, notAfter, checkedAt, reason } = certificate;
  const notice = domainNotice(domain);
  return [
    dnsWarning === null
      ? null
      : h.p
          .class("text-warning")
          .children(
            dnsWarning.detail === notice ? null : `${dnsWarning.detail} `,
            Since(h, `${domain.id}-warned`, "DNS warning since", dnsWarning.since),
          ),
    reason === null || reason === notice
      ? null
      : h.p.class("text-destructive-foreground").children(reason),
    issuer === null && notAfter === null && checkedAt === null
      ? null
      : h.div
          .class("flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground")
          .children(
            issuer === null ? null : h.span(`Issued by ${issuer}`),
            notAfter === null ? null : Since(h, `${domain.id}-expiry`, "Expiry", notAfter),
            checkedAt === null ? null : Since(h, `${domain.id}-tls`, "TLS checked", checkedAt),
          ),
  ];
};

const Redirect = <M>(h: Html.H<M>, { id, redirect }: Gateway.HttpDomain) =>
  redirect === null
    ? null
    : h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1").children(
        `Redirect ${redirect.status}`,
        CopyValue(h, {
          key: `${id}-details-redirect`,
          props: { text: redirect.to, what: "Redirect URL", long: "unfold" },
        }),
        h.span
          .class("text-muted-foreground")
          .children(
            redirect.preservePath ? "Keeps the original path" : "Replaces the original path",
          ),
      );

const ExpectedRecords = <M>(
  h: Html.H<M>,
  domain: Gateway.Domain,
  addresses: ReadonlyArray<string> | null,
) => {
  const proof = domain.kind === "http" && domain.verification.verifiedAt === null;
  const pointed = addressRecords(domain.hostname, addresses ?? []);
  return h.div
    .key("records")
    .children(
      h.p
        .class("font-medium")
        .children(proof ? "The TXT record proves ownership." : "Expected DNS records"),
      addresses !== null && pointed.length === 0
        ? InlineCallout(h, { tone: "warning", text: NO_ADDRESS })
        : null,
      UnitDnsRecords(
        h,
        `${domain.id}-records`,
        proof ? domainRecords(domain, addresses ?? []) : pointed,
      ),
    );
};

const Paths = <M>(
  h: Html.H<M>,
  domain: Gateway.HttpDomain,
  portNames: ReadonlyMap<string, string>,
) =>
  h.ul
    .key("paths")
    .class("flex flex-col gap-1")
    .children(
      domain.routes.map(({ path, portId, stripPrefix }) =>
        h.li
          .key(path)
          .class("flex flex-wrap items-center gap-x-2")
          .children(
            CopyValue(h, {
              key: `${domain.id}-path-${path}`,
              props: { text: path, what: "Path", long: "unfold" },
            }),
            Icon(h, "arrowRight", "size-3.5 text-muted-foreground"),
            h.span.class("font-mono").children(portNames.get(portId) ?? portId),
            stripPrefix ? h.span.class("text-muted-foreground").children("Strip prefix") : null,
          ),
      ),
    );

export const UnitDomainDetails = <M>(
  h: Html.H<M>,
  domain: Gateway.Domain,
  options: Checks<M> & {
    readonly addresses: ReadonlyArray<string> | null;
    readonly portNames: ReadonlyMap<string, string>;
  },
) =>
  h.div
    .class(
      "flex min-w-0 flex-col gap-3 rounded-lg border bg-background/50 p-3 text-xs wrap-anywhere phone:rounded-none phone:border-0 phone:border-l-2 phone:py-1 phone:pr-0",
    )
    .children(
      domain.kind === "direct"
        ? [
            ExpectedRecords(h, domain, options.addresses),
            isDnsTroubled(domain)
              ? h.div
                  .key("retry")
                  .class("self-start")
                  .children(
                    GatedButton(h, {
                      key: `${domain.id}-retry`,
                      props: {
                        label: "Retry",
                        size: "xs",
                        gate: options.right,
                        disabled: options.busy,
                        loading: options.checking,
                      },
                      onEmit: { Pressed: () => options.onCheck },
                    }),
                  )
              : null,
          ]
        : [
            Redirect(h, domain),
            domain.routes.length === 0 ? null : Paths(h, domain, options.portNames),
            ...CertificateFacts(h, domain),
            domain.provisionDns ? null : ExpectedRecords(h, domain, options.addresses),
            DnsChecks(h, domain, options),
          ],
    );
