import type { Schemas } from "../api/client.ts";
import { outOfBounds, portOf, rangeLabel } from "../org/ports.ts";

type Protocol = Schemas["Protocol"];
type PortRange = Pick<Schemas["PortRange"], "fromPort" | "toPort">;

export type ProtocolChoice = Protocol | "both";

/** Port exposure mode. Public ports never also route HTTP because raw TCP would bypass the HTTPS gateway. */
export type Exposure = "private" | "http" | "public";

export const EXPOSURE_LABELS: Record<Exposure, string> = {
  private: "Private",
  http: "Domain (HTTP)",
  public: "Public port",
};

export interface PortDraft {
  readonly container: string;
  readonly protocol: ProtocolChoice;
  readonly exposure: Exposure;
  readonly host: string;
}

export const EMPTY_PORT: PortDraft = {
  container: "",
  protocol: "tcp",
  exposure: "private",
  host: "",
};

export interface Claim {
  readonly hostPort: number;
  readonly protocol: Protocol;
}

export const protocolsOf = (choice: ProtocolChoice): ReadonlyArray<Protocol> =>
  choice === "both" ? ["tcp", "udp"] : [choice];

export const carriesTcp = (choice: ProtocolChoice) => choice !== "udp";

export const exposureOf = (draft: Pick<PortDraft, "protocol" | "exposure">): Exposure =>
  draft.exposure === "http" && !carriesTcp(draft.protocol) ? "private" : draft.exposure;

const inRange = (port: number, range: PortRange) => port >= range.fromPort && port <= range.toPort;

const takenFor = (port: number, protocols: ReadonlyArray<Protocol>, claims: ReadonlyArray<Claim>) =>
  claims.some((claim) => claim.hostPort === port && protocols.includes(claim.protocol));

export const allowedWords = (ranges: ReadonlyArray<PortRange>) =>
  ranges
    .toSorted((a, b) => a.fromPort - b.fromPort)
    .map(rangeLabel)
    .join(", ");

export const hostPortProblem = (
  typed: string,
  protocols: ReadonlyArray<Protocol>,
  ranges: ReadonlyArray<PortRange>,
  claims: ReadonlyArray<Claim>,
): string | null => {
  if (ranges.length === 0) return "This organisation has no public port ranges yet.";
  if (typed.trim() === "") return "Enter a public port.";
  const port = portOf(typed);
  if (port === null) return outOfBounds("Public port");
  if (!ranges.some((range) => inRange(port, range))) {
    return `Port is outside allowed ranges (${allowedWords(ranges)}).`;
  }
  return takenFor(port, protocols, claims) ? `Port ${port} is already published.` : null;
};

const freePorts = function* (
  ranges: ReadonlyArray<PortRange>,
  protocols: ReadonlyArray<Protocol>,
  claims: ReadonlyArray<Claim>,
) {
  for (const range of ranges.toSorted((a, b) => a.fromPort - b.fromPort)) {
    for (let port = range.fromPort; port <= range.toPort; port += 1) {
      if (!takenFor(port, protocols, claims)) yield port;
    }
  }
};

export const nextFreePort = (
  ranges: ReadonlyArray<PortRange>,
  protocols: ReadonlyArray<Protocol>,
  claims: ReadonlyArray<Claim>,
  current: number | null = null,
): number | null => {
  let first: number | null = null;
  for (const port of freePorts(ranges, protocols, claims)) {
    if (current === null || port > current) return port;
    if (first === null && port !== current) first = port;
  }
  return first;
};

export const refusedClaims = (draft: PortDraft): ReadonlyArray<Claim> => {
  const hostPort = portOf(draft.host);
  return hostPort === null
    ? []
    : protocolsOf(draft.protocol).map((protocol) => ({ hostPort, protocol }));
};

export const portDraftProblem = (
  draft: PortDraft,
  ranges: ReadonlyArray<PortRange>,
  claims: ReadonlyArray<Claim>,
): string | null => {
  if (portOf(draft.container) === null) return outOfBounds("Container port");
  return exposureOf(draft) === "public"
    ? hostPortProblem(draft.host, protocolsOf(draft.protocol), ranges, claims)
    : null;
};

export const portsOf = (draft: PortDraft): ReadonlyArray<Schemas["PortCreate"]> => {
  const containerPort = Number(draft.container);
  const exposure = exposureOf(draft);
  const hostPort = exposure === "public" ? Number(draft.host) : null;
  return protocolsOf(draft.protocol).map((protocol) => ({
    containerPort,
    protocol,
    ...(protocol === "tcp" && exposure === "http" ? { http: true } : {}),
    ...(hostPort === null ? {} : { hostPort }),
  }));
};

export const claimsOf = (drafts: ReadonlyArray<PortDraft>): ReadonlyArray<Claim> =>
  drafts.flatMap((draft) => {
    const hostPort = portOf(draft.host);
    return exposureOf(draft) === "public" && hostPort !== null
      ? protocolsOf(draft.protocol).map((protocol) => ({ hostPort, protocol }))
      : [];
  });
