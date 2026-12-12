import { useQuery } from "@tanstack/react-query";
import { Globe, Lock } from "lucide-react";

import { portsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { domainsQuery } from "../api/network.ts";
import { nodeIdentityQuery } from "../api/node.ts";
import { answered, failureOf, remoteOf } from "../api/remote.ts";
import { cn } from "../ui/cn.ts";
import { CopyMark, useCopy } from "../ui/CopyButton.tsx";
import { Tooltip as Root, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { formatHostPort } from "./addressFormat.ts";
import { certificateState, directAddress, directNameOf } from "./domains.ts";

export type AddressKind = "domain" | "port" | "inside";

export interface Address {
  readonly text: string;
  readonly kind: AddressKind;
  readonly port: number | null;
  readonly protocol: string | null;
  readonly certificate: ReturnType<typeof certificateState> | null;
  /** A domain that redirects visitors elsewhere instead of reaching the server. */
  readonly redirects: boolean;
}

/** Prefer a ready public endpoint over a redirect or a domain awaiting its certificate. */
export const primaryAddress = (addresses: ReadonlyArray<Address>) =>
  addresses.find(
    (address) =>
      address.kind !== "inside" &&
      !address.redirects &&
      (address.certificate === null || address.certificate === "active"),
  ) ?? addresses[0];

export const useAddressRead = (unit: Schemas["Unit"], enabled: boolean) => {
  const portsRead = remoteOf(useQuery({ ...portsQuery(unit.id), enabled }), (data) => data.ports);
  const domainsRead = remoteOf(
    useQuery({ ...domainsQuery(unit.id), enabled }),
    (data) => data.domains,
  );
  const nodeRead = remoteOf(useQuery(nodeIdentityQuery), (data) => data.node.addresses);
  // Disabled queries may still hold data from a previous access grant.
  const ports = enabled && answered(portsRead) ? portsRead.data : [];
  const domains = enabled && answered(domainsRead) ? domainsRead.data : [];
  const nodeAddresses = answered(nodeRead) ? nodeRead.data : [];
  const reads = [portsRead, domainsRead, nodeRead];
  return {
    addresses: addressesOf(unit, ports, domains, nodeAddresses),
    loading: enabled && reads.some((read) => read.state === "loading"),
    failure: enabled ? failureOf(reads) : null,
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
            certificate: null,
            redirects: false,
          },
        ]
      : ports.map((port) => ({
          text: `${unit.name}:${port.containerPort}`,
          kind: "inside",
          port: port.containerPort,
          protocol: port.protocol,
          certificate: null,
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
              certificate: certificateState(domain),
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
          certificate: null,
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
  const { copied: done, onClick } = useCopy(address.text, "Address");
  const port = address.kind !== "domain" ? /:[0-9]+$/u.exec(address.text)?.[0] : undefined;
  return (
    <span className={cn("flex min-w-0", className)}>
      <Root>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={`Copy ${address.text}, ${ADDRESS_WORD[address.kind].toLowerCase()}`}
              className="relative z-10 -mx-1 -my-1 flex min-h-7 min-w-0 copy-value items-center gap-1.5 rounded-md px-1"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onClick();
              }}
            />
          }
        >
          <AddressIcon kind={address.kind} />
          <span
            className={cn(
              "truncate font-mono text-xs tracking-tight",
              address.kind === "inside" && "text-muted-foreground",
              port !== undefined && "flex min-w-0",
            )}
          >
            {port === undefined ? (
              address.text
            ) : (
              <>
                <span className="truncate">{address.text.slice(0, -port.length)}</span>
                <span className="shrink-0">{port}</span>
              </>
            )}
          </span>
          <CopyMark copied={done} />
        </TooltipTrigger>
        <TooltipContent>
          {done ? "Copied" : `Copy ${address.text} (${ADDRESS_WORD[address.kind].toLowerCase()})`}
        </TooltipContent>
      </Root>
    </span>
  );
}

export const useAddresses = (unit: Schemas["Unit"], enabled: boolean): ReadonlyArray<Address> =>
  useAddressRead(unit, enabled).addresses;
