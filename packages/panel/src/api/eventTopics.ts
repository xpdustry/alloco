import type { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";

/** The key that every live read follows. */
export const EVERYTHING = "everything";

export type Topic =
  | Events.ResourceKind
  | "access"
  | "alert"
  | "backup"
  | "history"
  | "operation"
  | "run"
  /** The saved settings of a server, which its starts and stops do not change. */
  | "unit_settings";

const TOPIC_OF_PREFIX: Readonly<Record<Ids.Prefix, Topic>> = {
  alr: "alert",
  aud: "history",
  bak: "backup",
  bld: "build",
  bpl: "backup_policy",
  dnr: "domain",
  dom: "domain",
  ins: "node_health",
  int: "integration",
  inv: "access",
  mem: "access",
  mfl: "unit",
  op: "operation",
  org: "organisation",
  per: "access",
  prj: "project",
  prt: "port",
  rcp: "recipe",
  rcv: "recipe",
  rng: "port",
  rol: "access",
  run: "run",
  sbk: "backup",
  scv: "variables",
  ses: "access",
  shr: "access",
  spc: "unit",
  tok: "access",
  unt: "unit",
  upl: "volume",
  val: "volume",
  var: "variables",
  vol: "volume",
};

const isPrefix = (prefix: string): prefix is Ids.Prefix => Object.hasOwn(TOPIC_OF_PREFIX, prefix);

const idsOf = ({ resourceId, scope }: Events.CommittedEvent) =>
  Arr.dedupe([resourceId, scope.slice(scope.indexOf(":") + 1)].filter((id) => id !== null));

const topicOfDeleted = (id: string | null): Topic | typeof EVERYTHING => {
  const prefix = id?.slice(0, id.indexOf("_")) ?? "";
  return isPrefix(prefix) ? TOPIC_OF_PREFIX[prefix] : EVERYTHING;
};

const topicOf = (event: Events.CommittedEvent): Topic | typeof EVERYTHING => {
  switch (event.type) {
    case "unit.state":
    case "unit.start.failed":
      return "unit";
    case "operation.changed":
      return "operation";
    case "history.appended":
      return "history";
    case "domain.changed":
      return "domain";
    case "backup.changed":
      return "backup";
    case "alert.changed":
      return "alert";
    case "resource.changed":
      return event.data.kind;
    case "resource.deleted":
      return topicOfDeleted(event.resourceId);
    case "rights.changed":
    case "capabilities.invalidated":
      return EVERYTHING;
  }
};

/** The node leaves the revision out when nothing of the server itself was saved. */
const isSaved = (event: Events.CommittedEvent) =>
  event.type === "resource.deleted" ||
  (event.type === "resource.changed" && event.revision !== null);

/** The keys that an event invalidates. See `follows` for the reads that hold them. */
export const keysOf = (event: Events.CommittedEvent): ReadonlyArray<string> => {
  const topic = topicOf(event);
  if (topic === EVERYTHING) return [EVERYTHING];
  const units = idsOf(event).filter((id) => id.startsWith("unt_"));
  const about = Arr.isReadonlyArrayNonEmpty(units) ? units : ["*"];
  const topics: ReadonlyArray<Topic> =
    topic === "unit" && isSaved(event) ? [topic, "unit_settings"] : [topic];
  return topics.flatMap((each) => [each, ...about.map((id) => `${each}:${id}`)]);
};
