import { useQuery } from "@tanstack/react-query";
import { Check, Copy, Globe, Lock } from "lucide-react";
import { useState } from "react";

import { portsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { domainsQuery } from "../api/network.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { answered, failureOf, remoteOf } from "../api/remote.ts";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { Tooltip as Root, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { formatHostPort } from "./addressFormat.ts";
import { directAddress, directNameOf } from "./domains.ts";

export function DomainChip({ hostname }: { readonly hostname: string }) {
  return (
    <span className="inline-flex min-h-6 max-w-full items-center gap-1 rounded-md border border-addr-domain/30 bg-addr-domain/10 px-2 font-mono text-xs text-addr-domain">
      <Icon name="globe" className="size-3 shrink-0" />
      <span className="min-w-0 break-all">{hostname}</span>
    </span>
  );
}

export type AddressKind = "domain" | "port" | "inside";

export interface Address {
  readonly text: string;
  readonly kind: AddressKind;
  readonly port: number | null;
  readonly protocol: string | null;
  readonly pending: boolean;
  /** A domain that redirects visitors elsewhere instead of reaching the server. */
  readonly redirects: boolean;
}

export const useAddresses = (unit: Schemas["Unit"], enabled: boolean): ReadonlyArray<Address> =>
  useAddressRead(unit, enabled).addresses;

export const useAddressRead = (unit: Schemas["Unit"], enabled: boolean) => {
  const portsRead = remoteOf(useQuery({ ...portsQuery(unit.id), enabled }), (data) => data.ports);
  const domainsRead = remoteOf(
    useQuery({ ...domainsQuery(unit.id), enabled }),
    (data) => data.domains,
  );
  const nodeRead = remoteOf(useQuery(nodeIdentityQuery), (data) => data.node.addresses);
  const ports = answered(portsRead) ? portsRead.data : [];
  const domains = answered(domainsRead) ? domainsRead.data : [];
  const nodeAddresses = answered(nodeRead) ? nodeRead.data : [];
  return {
    addresses: addressesOf(unit, ports, domains, nodeAddresses),
    failure: failureOf([portsRead, domainsRead, nodeRead]),
  };
};

/** One line per text: a TCP+UDP pair behind one address reads once, as `tcp+udp`. */
const merged = (addresses: ReadonlyArray<Address>): ReadonlyArray<Address> => {
  const byText = new Map<string, Address>();
  for (const address of addresses) {
    const key = `${address.kind} ${address.text}`;
    const seen = byText.get(key);
    byText.set(
      key,
      seen === undefined
        ? address
        : {
            ...seen,
            port: seen.port === address.port ? seen.port : null,
            protocol: `${seen.protocol ?? ""}+${address.protocol ?? ""}`,
          },
    );
  }
  return [...byText.values()];
};

const addressesOf = (
  unit: Schemas["Unit"],
  ports: ReadonlyArray<Schemas["UnitPort"]>,
  domains: ReadonlyArray<Schemas["Domain"]>,
  nodeAddresses: ReadonlyArray<string>,
): ReadonlyArray<Address> => {
  const portOf = new Map(ports.map((port) => [port.id, port]));
  const inside: ReadonlyArray<Address> =
    ports.length === 0
      ? [
          {
            text: unit.name,
            kind: "inside",
            port: null,
            protocol: null,
            pending: false,
            redirects: false,
          },
        ]
      : ports.map((port) => ({
          text: `${unit.name}:${port.containerPort}`,
          kind: "inside",
          port: port.containerPort,
          protocol: port.protocol,
          pending: false,
          redirects: false,
        }));
  return merged([
    ...domains.flatMap((domain): ReadonlyArray<Address> =>
      domain.kind === "http"
        ? [
            {
              text: domain.hostname,
              kind: "domain",
              port: portOf.get(domain.portId)?.containerPort ?? null,
              protocol: portOf.get(domain.portId)?.protocol ?? null,
              pending: domain.acmeState !== "active",
              redirects: domain.redirect !== null,
            },
          ]
        : [],
    ),
    ...ports.flatMap((port): ReadonlyArray<Address> => {
      if (port.hostPort === null) return [];
      const name = directNameOf(port, ports, domains);
      return [
        {
          text:
            name === undefined
              ? formatHostPort(port.hostPort, nodeAddresses)
              : directAddress(name, port.hostPort),
          kind: "port",
          port: port.containerPort,
          protocol: port.protocol,
          pending: false,
          redirects: false,
        },
      ];
    }),
    ...inside,
  ]);
};

export const ADDRESS_WORD: Readonly<Record<AddressKind, string>> = {
  domain: "Public domain",
  port: "Public port",
  inside: "Private to project",
};

const ADDRESS_TONE: Readonly<Record<AddressKind, string>> = {
  domain: "text-addr-domain",
  port: "text-addr-port",
  inside: "text-muted-foreground",
};

function AddressIcon({ kind }: { readonly kind: AddressKind }) {
  const Glyph = kind === "inside" ? Lock : Globe;
  return (
    <span className={cn("inline-flex shrink-0 [&_svg]:size-3.5", ADDRESS_TONE[kind])}>
      <Glyph aria-hidden />
    </span>
  );
}

export function AddressLine({
  address,
  className,
}: {
  readonly address: Pick<Address, "kind" | "text">;
  readonly className?: string;
}) {
  const [done, setDone] = useState(false);
  return (
    <span className={cn("flex min-w-0", className)}>
      <Root>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={`Copy ${address.text}, ${ADDRESS_WORD[address.kind].toLowerCase()}`}
              className="relative z-10 -mx-1 -my-1 flex min-h-7 min-w-0 cursor-copy items-center gap-1.5 rounded-md px-1 focus-ring hover:bg-muted [&_svg]:size-3.5"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void navigator.clipboard.writeText(address.text).catch(() => undefined);
                setDone(true);
                setTimeout(() => setDone(false), 1200);
              }}
            />
          }
        >
          <AddressIcon kind={address.kind} />
          <span
            className={cn(
              "truncate font-mono text-xs tracking-tight",
              address.kind === "inside" && "text-muted-foreground",
            )}
          >
            {address.text}
          </span>
          <span className="shrink-0 text-muted-foreground">{done ? <Check /> : <Copy />}</span>
        </TooltipTrigger>
        <TooltipContent>
          {done ? "Copied" : `Copy (${ADDRESS_WORD[address.kind].toLowerCase()})`}
        </TooltipContent>
      </Root>
    </span>
  );
}
