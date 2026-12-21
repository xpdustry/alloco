import { ArrowRight, CornerUpRight } from "lucide-react";
import { useState } from "react";

import type { Capability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { useReleaseDomain, useUpdateDomain } from "../api/network.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyValue } from "../ui/CopyValue.tsx";
import { Td, Tr } from "../ui/DataTable.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Menu, type MenuEntry } from "../ui/Menu.tsx";
import { Toolbar } from "../ui/Toolbar.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { AddressLine } from "./Addresses.tsx";
import { DomainDetails } from "./DomainDetails.tsx";
import {
  certificateState,
  directAddress,
  domainNotice,
  factsOf,
  portsForDomain,
  type DomainFacts,
} from "./domains.ts";

type Domain = Schemas["Domain"];
type Port = Schemas["UnitPort"];

interface RowProps {
  readonly unit: Schemas["Unit"];
  readonly org: string | undefined;
  readonly domain: Domain;
  readonly ports: ReadonlyArray<Port> | undefined;
  readonly write: Capability;
  readonly editable: boolean;
  /** Whether the server has a choice of primary domain: more than one domain. */
  readonly choosable: boolean;
  readonly losesUrl?: boolean;
  readonly onEdit: () => void;
  readonly onReleased: () => void;
}

const PRIMARY_HINT =
  "On the next start, ALLOCO_DOMAIN uses this hostname. Only an exact HTTP domain provides ALLOCO_URL.";

/** The primary domain's mark, said only where there is a choice. */
function PrimaryBadge() {
  return (
    <Tooltip content={PRIMARY_HINT}>
      <Badge
        tone="outline"
        className="relative z-10 shrink-0 gap-1"
        aria-description={PRIMARY_HINT}
      >
        <Icon name="star" className="size-3 fill-current" />
        Primary
      </Badge>
    </Tooltip>
  );
}

function DomainActions({
  unit,
  domain,
  write,
  editable,
  choosable,
  losesUrl,
  onEdit,
  onReleased,
}: RowProps) {
  const [confirm, setConfirm] = useState(false);
  const release = useReleaseDomain(unit.id);
  const update = useUpdateDomain(unit.id, "primary");
  const gate = { disabled: !write.allowed || update.isPending, reason: write.reason };
  const entries: Array<MenuEntry> = [];
  if (choosable && !domain.primary && !domain.hostname.startsWith("*."))
    entries.push({
      key: "primary",
      label: losesUrl ? (
        <>
          Make primary
          <span className="block max-w-56 text-xs font-normal whitespace-normal text-muted-foreground">
            This removes the built-in ALLOCO_URL. Managed files that need it can block the next
            start.
          </span>
        </>
      ) : (
        "Make primary"
      ),
      icon: "star",
      onSelect: () => update.mutate({ domainId: domain.id, update: { primary: true } }),
      ...gate,
    });
  if (editable)
    entries.push({ key: "edit", label: "Edit domain…", icon: "edit", onSelect: onEdit, ...gate });
  entries.push({
    key: "release",
    label: "Release domain…",
    icon: "trash",
    danger: true,
    onSelect: () => setConfirm(true),
    ...gate,
  });
  return (
    <>
      <Menu
        toolbar
        className="ends-row"
        label={`Actions for ${domain.hostname}`}
        entries={entries}
        align="end"
      />
      {confirm ? (
        <ConfirmDialog
          title={`Release ${domain.hostname}?`}
          confirmLabel="Release domain"
          pending={release.isPending}
          error={release.error}
          onClose={() => setConfirm(false)}
          onConfirm={() => release.mutate(domain.id, { onSuccess: onReleased })}
        >
          {domain.kind === "direct" || domain.provisionDns
            ? "Alloco will remove the DNS records it manages for this domain. The server and its ports will stay in place."
            : "This server will stop serving the domain. You’ll need to remove its records at your DNS provider."}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function Destination({ unit, domain, ports }: Pick<RowProps, "unit" | "domain" | "ports">) {
  if (domain.kind === "http" && domain.redirect !== null) {
    return (
      <div className="flex items-center gap-2">
        <CornerUpRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <Badge tone="outline">{domain.redirect.status}</Badge>
        <CopyValue what="Redirect URL" text={domain.redirect.to} long="unfold" />
      </div>
    );
  }
  const targets =
    domain.kind === "direct"
      ? portsForDomain(domain, ports ?? [])
      : ports?.filter((port) => port.id === domain.portId);
  if (!targets?.length) return <span className="text-muted-foreground">Port unavailable</span>;
  const destinations = new Map(targets.map((port) => [port.containerPort, port]));
  const paths = domain.kind === "http" ? domain.routes.length : 0;
  return (
    <div className="flex flex-col gap-1">
      {[...destinations.values()].map((port) => (
        <div key={port.id} className="flex items-center gap-2">
          <ArrowRight
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground phone:hidden"
          />
          <AddressLine address={{ kind: "inside", text: `${unit.name}:${port.containerPort}` }} />
          {destinations.size > 1 ? (
            <span className="text-muted-foreground">{port.protocol.toUpperCase()}</span>
          ) : null}
          {paths > 0 ? (
            <span className="shrink-0 text-muted-foreground">
              +{paths} {paths === 1 ? "path" : "paths"}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function DomainStatus({
  facts,
  waiting,
}: {
  readonly facts: DomainFacts;
  readonly waiting: boolean;
}) {
  return (
    <>
      <Td className="@max-4xl:order-3">
        {typeof facts.certificate === "string" ? (
          <span>{facts.certificate}</span>
        ) : (
          <Badge tone={facts.certificate.tone}>
            <Icon name="lock" className="size-3" />
            {waiting ? null : <span className="@4xl:sr-only">TLS </span>}
            {facts.certificate.label}
          </Badge>
        )}
      </Td>
      <Td className="@max-4xl:order-3">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span
            className={cn(
              "inline-flex items-center gap-1.5",
              facts.records?.tone === "danger" && "text-destructive-foreground",
              facts.records?.tone === "warning" && "text-warning",
            )}
          >
            {facts.records ? (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full bg-current",
                  facts.records.tone === "success" && "bg-success",
                )}
              />
            ) : null}
            <span>
              {facts.records === null ? (
                <>
                  Manual<span className="@4xl:sr-only"> DNS</span>
                </>
              ) : (
                <>
                  <span className="@4xl:sr-only">DNS </span>
                  {facts.records.label}
                </>
              )}
            </span>
          </span>
          {facts.proxied ? <span className="text-muted-foreground">Proxied</span> : null}
        </div>
      </Td>
      <Td className="text-muted-foreground @max-4xl:order-3">{facts.access}</Td>
    </>
  );
}

const noticeColor = (facts: DomainFacts) => {
  const failed =
    facts.records?.tone === "danger" ||
    (typeof facts.certificate !== "string" && facts.certificate.tone === "danger");
  return failed ? "text-destructive-foreground" : "text-warning";
};

export function DomainRow(props: RowProps) {
  const { unit, domain, ports, org, write, choosable } = props;
  const [open, setOpen] = useState(false);
  const facts = factsOf(domain, ports ?? []);
  const notice = domainNotice(domain, facts);
  const hostPort =
    domain.kind === "direct" ? ports?.find((port) => port.id === domain.portId)?.hostPort : null;
  const details = open || notice !== null;
  return (
    // The trigger and panel belong to sibling rows. Never put a div inside tbody.
    <Disclosure.Root open={open} onOpenChange={setOpen} render={({ children }) => <>{children}</>}>
      <Tr
        className={cn(
          "group/row relative select-none @max-4xl:flex @max-4xl:flex-wrap @max-4xl:items-center @max-4xl:gap-x-3 @max-4xl:gap-y-1.5 @max-4xl:py-1.5 @max-4xl:pr-4 @max-4xl:pb-3 @max-4xl:pl-4 pointer-coarse:@max-4xl:gap-y-3 @max-4xl:[&>td]:h-auto @max-4xl:[&>td]:px-0 @max-4xl:[&>td]:py-0",
          details && "border-b-0 @max-4xl:pb-1.5",
        )}
      >
        {/* Narrow, the name shares its line with the actions alone; the facts wrap below, each kept whole. */}
        <Td className="h-11 @max-4xl:order-1 @max-4xl:min-w-0 @max-4xl:flex-1 @max-4xl:basis-beside-actions">
          <div className="flex min-w-0 items-center gap-2 @max-4xl:flex-wrap @max-4xl:gap-y-0">
            <AddressLine
              address={
                hostPort === null || hostPort === undefined
                  ? {
                      kind: "domain",
                      text: domain.hostname,
                      certificate: domain.kind === "http" ? certificateState(domain) : null,
                      redirects: domain.kind === "http" && domain.redirect !== null,
                    }
                  : { kind: "port", text: directAddress(domain.hostname, hostPort) }
              }
              className="min-w-0"
            />
            {choosable && domain.primary ? <PrimaryBadge /> : null}
          </div>
        </Td>
        <Td className="py-1 @max-4xl:order-3 @max-4xl:max-w-full @max-4xl:min-w-0">
          <Destination unit={unit} domain={domain} ports={ports} />
        </Td>
        <DomainStatus
          facts={facts}
          waiting={domain.kind === "http" && domain.acmeState === "waiting_for_dns"}
        />
        <Td className="@max-4xl:order-2 @max-4xl:shrink-0">
          <div className="flex min-h-11 items-center justify-end gap-1">
            <Disclosure.Trigger
              aria-label={`Details for ${domain.hostname}`}
              className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center text-muted-foreground outline-none group-hover/row:text-foreground after:absolute after:inset-0 after:z-1 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
            >
              <Icon
                name="chevronDown"
                className={cn(
                  "size-4 transition-transform duration-200 ease-panel motion-reduce:transition-none",
                  open && "rotate-180",
                )}
              />
            </Disclosure.Trigger>
            <div className="relative z-10">
              <Toolbar>
                <DomainActions {...props} />
              </Toolbar>
            </div>
          </div>
        </Td>
      </Tr>
      {notice !== null ? (
        <Tr className={cn("hover:bg-transparent @max-4xl:block", open && "border-b-0")}>
          <Td colSpan={6} className="h-auto pb-3 @max-4xl:block @4xl:pt-2 phone:px-4">
            <Disclosure.Trigger
              className={cn(
                "touch-target flex min-h-6 w-full items-start gap-1.5 rounded-sm text-left focus-ring hover:underline pointer-coarse:min-h-11 pointer-coarse:py-2",
                noticeColor(facts),
              )}
            >
              <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
              <span className={open ? "wrap-anywhere" : "line-clamp-1"}>{notice}</span>
            </Disclosure.Trigger>
          </Td>
        </Tr>
      ) : null}
      <Disclosure.Panel
        render={(panel) => (
          <Tr className="hover:bg-transparent @max-4xl:block">
            <Td colSpan={6} className="h-auto @max-4xl:block pointer-coarse:h-auto phone:px-4">
              <div {...panel} />
            </Td>
          </Tr>
        )}
      >
        <div className={cn("pb-3", !notice && "@4xl:pt-2")}>
          <DomainDetails unit={unit} org={org} domain={domain} facts={facts} write={write} />
        </div>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}
