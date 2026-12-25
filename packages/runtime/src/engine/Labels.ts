import * as Arr from "effect/Array";
import * as Record from "effect/Record";

export const Label = {
  installation: "alloco.installation",
  kind: "alloco.kind",
  organisation: "alloco.organisation",
  project: "alloco.project",
  unit: "alloco.unit",
  /** Names from when the container was created, for people who list containers. Only the IDs identify. */
  organisationName: "alloco.organisation.name",
  projectName: "alloco.project.name",
  unitName: "alloco.unit.name",
  volume: "alloco.volume",
  spec: "alloco.spec",
  /** A gateway's `<http>/<https>` host ports. Absent for 80 and 443. */
  gatewayPorts: "alloco.gateway.ports",
  operation: "alloco.operation",
  step: "alloco.step",
  /** On a container an operator runs from the node's own image, such as `alloco recover`. */
  tool: "alloco.tool",
} as const;

const Kinds = [
  "project-network",
  "volume",
  "server",
  "installer",
  "helper",
  "gateway",
  "gateway-volume",
  "recipe-volume",
  "builder",
  "build-network",
] as const;

export type Kind = (typeof Kinds)[number];

export type ResourceType = "container" | "network" | "volume";

const RESOURCE_KINDS: Readonly<Record<ResourceType, ReadonlySet<string>>> = {
  container: new Set<Kind>(["server", "installer", "helper", "gateway", "builder"]),
  network: new Set<Kind>(["project-network", "build-network"]),
  volume: new Set<Kind>(["volume", "gateway-volume", "recipe-volume"]),
};

export type Labels = Readonly<Record<string, string>>;

// A server may not claim to be the worker of an operation.
const STEP_KINDS: ReadonlySet<string> = new Set<Kind>(["installer", "helper", "builder"]);

export const isStepWorker = (found: { readonly labels: Labels }): boolean =>
  STEP_KINDS.has(found.labels[Label.kind] ?? "");

export const isOwned = (resource: ResourceType, installation: string, found: Labels): boolean => {
  if (found[Label.installation] !== installation) return false;
  const kind = found[Label.kind];
  return kind !== undefined && RESOURCE_KINDS[resource].has(kind);
};

export const isOwnedEvent = (
  installation: string,
  event: { readonly type: string; readonly attributes: Labels },
): boolean =>
  event.type === "container" || event.type === "network" || event.type === "volume"
    ? isOwned(event.type, installation, event.attributes)
    : event.attributes[Label.installation] === installation;

/** Formats `alloco.<installation>.<id>...` using stable IDs so UI renames never recreate engine objects. */
export const objectName = (installation: string, ...ids: ReadonlyArray<string>) =>
  Arr.join(["alloco", installation, ...ids], ".");

export const carries = (found: Labels, expected: Labels): boolean =>
  Arr.every(Record.toEntries(expected), ([key, value]) => found[key] === value);
