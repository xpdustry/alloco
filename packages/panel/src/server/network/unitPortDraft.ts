import type { Access, Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import { listWords } from "../../ui/format.ts";

const MAX_PORT = 65_535;

export interface PortClaim {
  readonly hostPort: number;
  readonly protocol: Catalog.Protocol;
}

type Span = Pick<Access.PortRange, "fromPort" | "toPort">;

export const PortDraft = Schema.Struct({
  container: Schema.String,
  protocol: Schema.Literals(["tcp", "udp", "both"]),
  exposure: Schema.Literals(["private", "http", "public"]),
  host: Schema.String,
});
export type PortDraft = typeof PortDraft.Type;

export const EMPTY_PORT: PortDraft = {
  container: "",
  protocol: "tcp",
  exposure: "private",
  host: "",
};

export const portIn = (typed: string) => {
  const port = Number(typed);
  return typed.trim() !== "" && Number.isInteger(port) && port >= 1 && port <= MAX_PORT
    ? port
    : null;
};

export const outOfBounds = (what: string) => `${what} must be between 1 and ${MAX_PORT}.`;

export const byStart = (spans: ReadonlyArray<Span>) =>
  spans.toSorted((one, other) => one.fromPort - other.fromPort);

const spanLabel = ({ fromPort, toPort }: Span) =>
  fromPort === toPort ? `${fromPort}` : `${fromPort}–${toPort}`;

export const spansWords = (spans: ReadonlyArray<Span>) => byStart(spans).map(spanLabel).join(", ");

export const protocolsOf = (
  choice: PortDraft["protocol"],
): readonly [Catalog.Protocol, ...ReadonlyArray<Catalog.Protocol>] =>
  choice === "both" ? ["tcp", "udp"] : [choice];

export const exposureOf = ({ protocol, exposure }: PortDraft) =>
  protocol === "udp" && exposure === "http" ? "private" : exposure;

export const isTaken = (
  port: number,
  protocols: ReadonlyArray<Catalog.Protocol>,
  claims: ReadonlyArray<PortClaim>,
) => claims.some(({ hostPort, protocol }) => hostPort === port && protocols.includes(protocol));

export interface PublicPorts {
  readonly orgName: string;
  readonly ranges: ReadonlyArray<Span> | null;
  readonly claims: ReadonlyArray<PortClaim>;
}

export const publicPortProblem = (
  typed: string,
  protocols: ReadonlyArray<Catalog.Protocol>,
  { orgName, ranges, claims }: PublicPorts,
) => {
  if (ranges === null) return "The available ports have not loaded yet.";
  if (ranges.length === 0) return "This organisation has no public port ranges yet.";
  if (typed.trim() === "") return "Enter a public port.";
  const port = portIn(typed);
  if (port === null) return outOfBounds("Public port");
  if (!ranges.some(({ fromPort, toPort }) => port >= fromPort && port <= toPort))
    return `Outside ${orgName.endsWith("s") ? `${orgName}'` : `${orgName}'s`} allowed port ranges.`;
  return isTaken(port, protocols, claims) ? `Port ${port} is already published.` : null;
};

export const nextFreePort = (
  typed: string,
  protocols: ReadonlyArray<Catalog.Protocol>,
  { ranges, claims }: PublicPorts,
) => {
  const current = portIn(typed);
  let first: number | null = null;
  for (const { fromPort, toPort } of byStart(ranges ?? [])) {
    for (let port = fromPort; port <= toPort; port += 1) {
      if (port === current || isTaken(port, protocols, claims)) continue;
      if (current === null || port > current) return port;
      first ??= port;
    }
  }
  return first;
};

export const rangesHint = ({ ranges }: PublicPorts) => {
  if (ranges === null) return "Loading allowed ports…";
  return ranges.length === 0 ? "A node admin can add a range." : `Allowed: ${spansWords(ranges)}`;
};

const freeSpans = (
  ranges: ReadonlyArray<Span>,
  protocols: ReadonlyArray<Catalog.Protocol>,
  claims: ReadonlyArray<PortClaim>,
) => {
  const taken = claims
    .filter(({ protocol }) => protocols.includes(protocol))
    .map(({ hostPort }) => hostPort)
    .toSorted((one, other) => one - other);
  return byStart(ranges).flatMap((range) => {
    const free: Array<Span> = [];
    let at = range.fromPort;
    for (const port of taken) {
      if (port < at || port > range.toPort) continue;
      if (port > at) free.push({ fromPort: at, toPort: port - 1 });
      at = port + 1;
    }
    if (at <= range.toPort) free.push({ fromPort: at, toPort: range.toPort });
    return free;
  });
};

const MAX_SPANS = 3;

export const freePortsHint = (
  protocols: ReadonlyArray<Catalog.Protocol>,
  { orgName, ranges, claims }: PublicPorts,
) => {
  if (ranges === null) return "Loading available ports…";
  const free = freeSpans(ranges, protocols, claims);
  if (free.length === 0) return `No free ports available in ${orgName}.`;
  const more = free.length - MAX_SPANS;
  return `Available in ${orgName}: ${spansWords(free.slice(0, MAX_SPANS))}${more > 0 ? ` and ${more} more` : ""}`;
};

export const containerPortProblem = (
  { container, protocol }: PortDraft,
  ports: ReadonlyArray<Catalog.UnitPort>,
) => {
  const containerPort = portIn(container);
  if (containerPort === null) return outOfBounds("Container port");
  const present = protocolsOf(protocol).filter((each) =>
    ports.some((port) => port.containerPort === containerPort && port.protocol === each),
  );
  return present.length === protocolsOf(protocol).length
    ? `Port ${containerPort} already exists for ${listWords(present.map((each) => each.toUpperCase()))}.`
    : null;
};

export const portCreatesOf = (
  draft: PortDraft,
): readonly [Catalog.PortCreate, ...ReadonlyArray<Catalog.PortCreate>] => {
  const containerPort = portIn(draft.container) ?? 1;
  const exposure = exposureOf(draft);
  const hostPort = exposure === "public" ? portIn(draft.host) : null;
  const create = (protocol: Catalog.Protocol): Catalog.PortCreate => ({
    containerPort,
    protocol,
    ...(protocol === "tcp" && exposure === "http" ? { http: true } : {}),
    ...(hostPort === null ? {} : { hostPort }),
  });
  const [first, ...rest] = protocolsOf(draft.protocol);
  return [create(first), ...rest.map(create)];
};

export const portLabel = ({
  containerPort,
  protocol,
}: Pick<Catalog.UnitPort, "containerPort" | "protocol">) => `${containerPort}/${protocol}`;
