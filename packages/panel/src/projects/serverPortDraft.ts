import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

const MAX_PORT = 65_535;

export const ProtocolChoice = Schema.Literals(["tcp", "udp", "both"]);
export type ProtocolChoice = typeof ProtocolChoice.Type;

export const Exposure = Schema.Literals(["private", "http", "public"]);
export type Exposure = typeof Exposure.Type;

export const EXPOSURE_LABELS: Readonly<Record<Exposure, string>> = {
  private: "Private",
  http: "Domain (HTTP)",
  public: "Public port",
};

export const PortDraft = Schema.Struct({
  id: Schema.Finite,
  container: Schema.String,
  protocol: ProtocolChoice,
  exposure: Exposure,
  host: Schema.String,
});
export type PortDraft = typeof PortDraft.Type;

const PortRoomSchema = Schema.Struct({
  ranges: Schema.Array(Schema.Struct({ fromPort: Schema.Finite, toPort: Schema.Finite })),
  claims: Schema.Array(Schema.Struct({ hostPort: Schema.Finite, protocol: Catalog.Protocol })),
});
export type PortRoom = typeof PortRoomSchema.Type;
type PortRange = PortRoom["ranges"][number];
type PortClaim = PortRoom["claims"][number];

export const nextRowId = (rows: ReadonlyArray<{ readonly id: number }>) =>
  rows.reduce((highest, { id }) => Math.max(highest, id), 0) + 1;

export const portOf = (typed: string) => {
  const port = Number(typed);
  return typed.trim() !== "" && Number.isInteger(port) && port >= 1 && port <= MAX_PORT
    ? port
    : null;
};

const outOfBounds = (field: string) => `${field} must be between 1 and ${MAX_PORT}.`;

export const protocolsOf = (choice: ProtocolChoice): ReadonlyArray<Catalog.Protocol> =>
  choice === "both" ? ["tcp", "udp"] : [choice];

export const effectiveExposure = ({
  protocol,
  exposure,
}: Pick<PortDraft, "protocol" | "exposure">): Exposure =>
  exposure === "http" && protocol === "udp" ? "private" : exposure;

const isClaimed = (
  port: number,
  protocols: ReadonlyArray<Catalog.Protocol>,
  claims: ReadonlyArray<PortClaim>,
) => claims.some((claim) => claim.hostPort === port && protocols.includes(claim.protocol));

const rangeLabel = ({ fromPort, toPort }: PortRange) =>
  fromPort === toPort ? `${fromPort}` : `${fromPort}–${toPort}`;

const inOrder = (ranges: ReadonlyArray<PortRange>) =>
  ranges.toSorted((a, b) => a.fromPort - b.fromPort);

export const allowedPortsLabel = (ranges: ReadonlyArray<PortRange>) =>
  inOrder(ranges).map(rangeLabel).join(", ");

export const draftClaims = (ports: ReadonlyArray<PortDraft>): ReadonlyArray<PortClaim> =>
  ports.flatMap((port) => {
    const hostPort = portOf(port.host);
    return effectiveExposure(port) === "public" && hostPort !== null
      ? protocolsOf(port.protocol).map((protocol) => ({ hostPort, protocol }))
      : [];
  });

export const nextFreePort = (room: PortRoom, choice: ProtocolChoice): number | null => {
  const protocols = protocolsOf(choice);
  for (const { fromPort, toPort } of inOrder(room.ranges)) {
    for (let port = fromPort; port <= toPort; port += 1) {
      if (!isClaimed(port, protocols, room.claims)) return port;
    }
  }
  return null;
};

export interface PortProblem {
  readonly field: "container" | "host";
  readonly message: string;
}

const hostProblem = (port: PortDraft, { ranges, claims }: PortRoom): string | null => {
  if (ranges.length === 0) return "This organisation does not have any public port ranges yet.";
  if (port.host.trim() === "") return "Enter a public port.";
  const host = portOf(port.host);
  if (host === null) return outOfBounds("Public port");
  if (!ranges.some(({ fromPort, toPort }) => host >= fromPort && host <= toPort)) {
    return `Port is outside allowed ranges (${allowedPortsLabel(ranges)}).`;
  }
  return isClaimed(host, protocolsOf(port.protocol), claims)
    ? `Port ${host} is already published.`
    : null;
};

export const portProblems = (
  ports: ReadonlyArray<PortDraft>,
  room: PortRoom,
): ReadonlyArray<PortProblem | null> => {
  const listed = new Set<string>();
  return ports.map((port) => {
    const container = portOf(port.container);
    if (container === null) {
      return { field: "container", message: outOfBounds("Container port") };
    }
    const keys = protocolsOf(port.protocol).map((protocol) => `${container}/${protocol}`);
    const repeated = keys.some((key) => listed.has(key));
    for (const key of keys) listed.add(key);
    if (repeated) {
      return { field: "container", message: "Each container port can only be listed once." };
    }
    if (effectiveExposure(port) !== "public") return null;
    const others = ports.filter(({ id }) => id !== port.id);
    const message = hostProblem(port, {
      ranges: room.ranges,
      claims: [...room.claims, ...draftClaims(others)],
    });
    return message === null ? null : { field: "host", message };
  });
};

export const publishPorts = (
  ports: ReadonlyArray<PortDraft>,
  { ranges, claims }: PortRoom,
): ReadonlyArray<PortDraft> => {
  const taken = [...claims, ...draftClaims(ports)];
  return ports.map((port) => {
    if (port.exposure !== "public" || port.host !== "") return port;
    const host = nextFreePort({ ranges, claims: taken }, port.protocol);
    if (host === null) return { ...port, exposure: "private" };
    const published = { ...port, host: `${host}` };
    taken.push(...draftClaims([published]));
    return published;
  });
};

export const portCreatesOf = (port: PortDraft): ReadonlyArray<Catalog.PortCreate> => {
  const exposure = effectiveExposure(port);
  return protocolsOf(port.protocol).map((protocol) => ({
    containerPort: Number(port.container),
    protocol,
    ...(protocol === "tcp" && exposure === "http" ? { http: true } : {}),
    ...(exposure === "public" ? { hostPort: Number(port.host) } : {}),
  }));
};

export const portSummary = (port: PortDraft) => {
  const reach = {
    private: "private",
    http: "domains over HTTP",
    public: `public: open to the internet on port ${port.host.trim()}`,
  }[effectiveExposure(port)];
  return `${port.container.trim()}/${protocolsOf(port.protocol).join("+")}, ${reach}`;
};
