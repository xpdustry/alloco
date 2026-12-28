import { Catalog } from "@alloco/contract";
import * as Schema from "effect/Schema";

import {
  byStart,
  exposureOf,
  isTaken,
  outOfBounds,
  portCreatesOf,
  portIn,
  protocolsOf,
  spansWords,
} from "../server/network/unitPortDraft.ts";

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
type PortClaim = PortRoom["claims"][number];

export const nextRowId = (rows: ReadonlyArray<{ readonly id: number }>) =>
  rows.reduce((highest, { id }) => Math.max(highest, id), 0) + 1;

export const portOf = portIn;
export { portCreatesOf, protocolsOf };
export const allowedPortsLabel = spansWords;

export const effectiveExposure = ({
  protocol,
  exposure,
}: Pick<PortDraft, "protocol" | "exposure">): Exposure =>
  exposureOf({ container: "", host: "", protocol, exposure });

export const draftClaims = (ports: ReadonlyArray<PortDraft>): ReadonlyArray<PortClaim> =>
  ports.flatMap((port) => {
    const hostPort = portIn(port.host);
    return effectiveExposure(port) === "public" && hostPort !== null
      ? protocolsOf(port.protocol).map((protocol) => ({ hostPort, protocol }))
      : [];
  });

export const nextFreePort = (room: PortRoom, choice: ProtocolChoice): number | null => {
  const protocols = protocolsOf(choice);
  for (const { fromPort, toPort } of byStart(room.ranges)) {
    for (let port = fromPort; port <= toPort; port += 1) {
      if (!isTaken(port, protocols, room.claims)) return port;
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
  const host = portIn(port.host);
  if (host === null) return outOfBounds("Public port");
  if (!ranges.some(({ fromPort, toPort }) => host >= fromPort && host <= toPort)) {
    return `Port is outside allowed ranges (${spansWords(ranges)}).`;
  }
  return isTaken(host, protocolsOf(port.protocol), claims)
    ? `Port ${host} is already published.`
    : null;
};

export const portProblems = (
  ports: ReadonlyArray<PortDraft>,
  room: PortRoom,
): ReadonlyArray<PortProblem | null> => {
  const listed = new Set<string>();
  return ports.map((port) => {
    const container = portIn(port.container);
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

export const portSummary = (port: PortDraft) => {
  const reach = {
    private: "private",
    http: "domains over HTTP",
    public: `public: open to the internet on port ${port.host.trim()}`,
  }[effectiveExposure(port)];
  return `${port.container.trim()}/${protocolsOf(port.protocol).join("+")}, ${reach}`;
};
