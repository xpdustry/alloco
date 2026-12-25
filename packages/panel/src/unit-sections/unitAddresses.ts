import type { Catalog, Gateway } from "@alloco/contract";

import { certificateState, directAddress, hostAddress, portsOfDomain } from "./unitDomainViews.ts";

export interface Address {
  readonly text: string;
  readonly kind: "domain" | "port" | "inside";
  readonly port: number | null;
  readonly protocol: string | null;
  readonly certificate: ReturnType<typeof certificateState> | null;
  readonly redirects: boolean;
  readonly primary: boolean;
}

/** A TCP and UDP pair behind one address reads once, as `tcp+udp`. */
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

const PLAIN = { certificate: null, redirects: false, primary: false } as const;

export const addressesOf = (options: {
  readonly unit: Pick<Catalog.Unit, "name">;
  readonly ports: ReadonlyArray<Catalog.UnitPort>;
  readonly domains: ReadonlyArray<Gateway.Domain>;
  readonly nodeAddresses: ReadonlyArray<string>;
}): ReadonlyArray<Address> => {
  const { unit, ports, domains, nodeAddresses } = options;
  const portOf = new Map(ports.map((port) => [port.id, port]));
  const directTo = (port: Catalog.UnitPort) =>
    domains.find(
      (domain) =>
        domain.kind === "direct" && portsOfDomain(domain, ports).some(({ id }) => id === port.id),
    );
  const addresses = merged([
    ...domains.flatMap((domain): ReadonlyArray<Address> => {
      if (domain.kind !== "http") return [];
      const port = portOf.get(domain.portId);
      return [
        {
          text: domain.hostname,
          kind: "domain",
          port: port?.containerPort ?? null,
          protocol: port?.protocol ?? null,
          certificate: certificateState(domain),
          redirects: domain.redirect !== null,
          primary: domain.primary,
        },
      ];
    }),
    ...ports.flatMap((port): ReadonlyArray<Address> => {
      if (port.hostPort === null) return [];
      const direct = directTo(port);
      return [
        {
          ...PLAIN,
          text:
            direct === undefined
              ? hostAddress(port.hostPort, nodeAddresses)
              : directAddress(direct.hostname, port.hostPort),
          kind: "port",
          port: port.containerPort,
          protocol: port.protocol,
          primary: direct?.primary === true,
        },
      ];
    }),
    ...(ports.length === 0
      ? [{ ...PLAIN, text: unit.name, kind: "inside", port: null, protocol: null } as const]
      : ports.map(
          (port) =>
            ({
              ...PLAIN,
              text: `${unit.name}:${port.containerPort}`,
              kind: "inside",
              port: port.containerPort,
              protocol: port.protocol,
            }) as const,
        )),
  ]);
  return addresses.toSorted((a, b) => Number(b.primary) - Number(a.primary));
};

/** Without a primary domain, a ready public address comes before a redirect or a waiting domain. */
export const primaryAddress = (addresses: ReadonlyArray<Address>) =>
  addresses.find(({ primary }) => primary) ??
  addresses.find(
    ({ kind, redirects, certificate }) =>
      kind !== "inside" && !redirects && (certificate === null || certificate === "active"),
  ) ??
  addresses[0];

export const addressStatus = ({
  kind,
  certificate,
  redirects,
}: Pick<Address, "kind" | "certificate" | "redirects">) => {
  if (kind !== "domain") return null;
  if (certificate === "failed") return "Certificate failed";
  if (certificate === "waiting_for_dns") return "Waiting for DNS";
  if (certificate === "pending") return "Certificate pending";
  return redirects ? "HTTPS redirect" : null;
};
