import type { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Query } from "effect/ui";

export const FleetTag = Query.Tag("fleet");

export type Topic =
  | Events.ResourceKind
  | "access"
  | "alert"
  | "backup"
  | "history"
  | "operation"
  | "run";

export interface Change {
  readonly topic: Topic | "everything";
  /** The resource and what it belongs to. */
  readonly ids: ReadonlyArray<string>;
  readonly resource: string | null;
}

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

const topicOfDeleted = (id: string | null): Change["topic"] => {
  const prefix = id?.slice(0, id.indexOf("_")) ?? "";
  return isPrefix(prefix) ? TOPIC_OF_PREFIX[prefix] : "everything";
};

const topicOf = (event: Events.CommittedEvent): Change["topic"] => {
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
      return "everything";
  }
};

export const changeOf = (event: Events.CommittedEvent): Change => ({
  topic: topicOf(event),
  ids: idsOf(event),
  resource: event.resourceId,
});
