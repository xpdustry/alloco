import type { Schemas } from "../api/client.ts";
import { covers, freeSpans, possessive, spansWords, type Span } from "../org/portMap.ts";
import { outOfBounds, portOf } from "../org/ports.ts";
import { nextFreePort, type Claim } from "../projects/portDraft.ts";

type Protocol = Schemas["Protocol"];

export interface PortContext {
  readonly orgName: string;
  readonly ranges: ReadonlyArray<Span>;
  readonly protocol: Protocol;
  readonly claims: ReadonlyArray<Claim>;
}

export const othersClaims = (
  claims: ReadonlyArray<Claim>,
  port: Pick<Schemas["UnitPort"], "hostPort" | "protocol">,
) =>
  claims.filter((claim) => !(claim.hostPort === port.hostPort && claim.protocol === port.protocol));

const takenPorts = (context: PortContext) =>
  context.claims
    .filter((claim) => claim.protocol === context.protocol)
    .map((claim) => claim.hostPort);

const publicPortProblem = (typed: string, context: PortContext): string | null => {
  if (context.ranges.length === 0)
    return `${context.orgName} has no public port ranges configured.`;
  if (typed.trim() === "") return "Enter a public port.";
  const port = portOf(typed);
  if (port === null) return outOfBounds("Public port");
  if (!covers(context.ranges, port)) {
    return `Outside ${possessive(context.orgName)} allowed port ranges.`;
  }
  return takenPorts(context).includes(port) ? `Port ${port} is already published.` : null;
};

const suggestedPort = (typed: string, context: PortContext) =>
  nextFreePort(context.ranges, [context.protocol], context.claims, portOf(typed));

const freeWords = (context: PortContext) => {
  const free = freeSpans(context.ranges, takenPorts(context));
  return free.length === 0 ? null : `Available in ${context.orgName}: ${spansWords(free)}`;
};

export interface EditView {
  readonly error: string | null;
  readonly offer: number | null;
  readonly hostPort: number | null;
  readonly ready: boolean;
  readonly free: string | null;
}

export const editView = (
  typed: string,
  current: number | null,
  context: PortContext | null,
): EditView => {
  if (context === null) {
    return { error: null, offer: null, hostPort: null, ready: false, free: null };
  }
  const problem = publicPortProblem(typed, context);
  const hostPort = portOf(typed);
  return {
    error: typed === "" ? null : problem,
    offer: problem === null ? null : suggestedPort(typed, context),
    hostPort,
    ready: problem === null && hostPort !== current,
    free: freeWords(context),
  };
};
