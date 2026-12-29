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

const KINDS = {
  container: ["server", "installer", "helper", "gateway", "builder"],
  network: ["project-network", "build-network"],
  volume: ["volume", "gateway-volume", "recipe-volume"],
} as const;

export type ResourceType = keyof typeof KINDS;
export type Kind = (typeof KINDS)[ResourceType][number];

export type Labels = Readonly<Record<string, string>>;

/** A server may not claim to be the worker of an operation. */
export const isStepWorker = ({ labels }: { readonly labels: Labels }): boolean =>
  ["installer", "helper", "builder"].includes(labels[Label.kind] ?? "");

export const isOwned = (resource: ResourceType, installation: string, found: Labels): boolean =>
  found[Label.installation] === installation &&
  KINDS[resource].some((kind) => kind === found[Label.kind]);

/** Formats `alloco.<installation>.<id>...` using stable IDs so UI renames never recreate engine objects. */
export const objectName = (installation: string, ...ids: ReadonlyArray<string>) =>
  Arr.join(["alloco", installation, ...ids], ".");

export const carries = (found: Labels, expected: Labels): boolean =>
  Arr.every(Record.toEntries(expected), ([key, value]) => found[key] === value);
