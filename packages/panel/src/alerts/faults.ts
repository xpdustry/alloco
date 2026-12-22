/**
 * What the bell lists: open alerts and operations stuck part-way, as
 * one row each, grouped by how bad they are.
 */
import type { Schemas } from "../api/client.ts";
import { humanize } from "../operations/words.ts";

type Alert = Schemas["Alert"];
type Operation = Schemas["Operation"];

export type FaultGroup = "halted" | "failed" | "tokens" | "full" | "timeout";

/** Most severe first. */
const GROUPS: ReadonlyArray<FaultGroup> = ["halted", "failed", "tokens", "full", "timeout"];

export const GROUP_LABELS: Readonly<Record<FaultGroup, string>> = {
  halted: "Halted",
  failed: "Failed",
  tokens: "API tokens",
  full: "Nearly full",
  timeout: "Soft timeout",
};

/** `crash` reads as `oom` once the server's runs show it ran out of memory. */
export type FaultKind =
  | "crash"
  | "oom"
  | "backup"
  | "certificate"
  | "volume"
  | "timeout"
  | "expiring"
  | "expired"
  | "operation";

export interface Fault {
  readonly key: string;
  readonly kind: FaultKind;
  readonly group: FaultGroup;
  /** What the fault is about: a server, a volume or a hostname. */
  readonly subject: string;
  readonly mono: boolean;
  /** Where it lives, quietly under the title: a project, a server, the node, or your account. */
  readonly place: string | null;
  readonly at: string;
  readonly unit: string | null;
  readonly project: string | null;
  readonly alert: Alert | null;
  readonly operation: Operation | null;
}

export interface Names {
  readonly units: ReadonlyMap<string, { readonly name: string; readonly project: string }>;
  readonly projects: ReadonlyMap<string, string>;
}

const after = (prefix: string, value: string) =>
  value.startsWith(prefix) ? value.slice(prefix.length) : null;

const KIND_GROUPS: Readonly<Record<Alert["kind"], FaultGroup>> = {
  crash_loop_halted: "halted",
  backup_failed: "failed",
  certificate_failed: "failed",
  volume_near_full: "full",
  dependency_ready_timeout: "timeout",
  token_expiring: "tokens",
  token_expired: "tokens",
};

const KINDS: Readonly<Record<Alert["kind"], FaultKind>> = {
  crash_loop_halted: "crash",
  backup_failed: "backup",
  certificate_failed: "certificate",
  volume_near_full: "volume",
  dependency_ready_timeout: "timeout",
  token_expiring: "expiring",
  token_expired: "expired",
};

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

const placeOf = (unit: string | null, project: string | null, names: Names) => {
  const owner = unit === null ? project : (names.units.get(unit)?.project ?? project);
  return owner === null ? null : (names.projects.get(owner) ?? null);
};

const subjectOf = (alert: Alert, unit: string | null, names: Names): string => {
  if (alert.kind === "certificate_failed") return after("domain:", alert.subject) ?? alert.subject;
  if (alert.kind === "backup_failed" || alert.kind === "volume_near_full")
    return text(alert.detail["volume"]) ?? "A volume";
  if (alert.kind === "token_expiring" || alert.kind === "token_expired")
    return text(alert.detail["token"]) ?? "An API token";
  return (
    (unit === null ? undefined : names.units.get(unit)?.name) ??
    text(alert.detail["unit"]) ??
    "A server"
  );
};

export const alertFault = (alert: Alert, names: Names): Fault => {
  const unit = after("unit:", alert.subject) ?? after("unit:", alert.scope);
  const project = after("project:", alert.scope);
  const certificate = alert.kind === "certificate_failed";
  const personal = alert.scope.startsWith("person:");
  return {
    key: alert.id,
    kind: KINDS[alert.kind],
    group: KIND_GROUPS[alert.kind],
    subject: subjectOf(alert, unit, names),
    mono: certificate || personal,
    place: personal
      ? "Your account"
      : certificate && alert.scope === "node"
        ? "Node"
        : certificate && unit !== null
          ? (names.units.get(unit)?.name ?? placeOf(unit, project, names))
          : placeOf(unit, project, names),
    at: alert.lastRaisedAt,
    unit,
    project,
    alert,
    operation: null,
  };
};

export const operationFault = (operation: Operation, names: Names): Fault => {
  const unit = after("unit:", operation.scope);
  const project = after("project:", operation.scope);
  return {
    key: operation.id,
    kind: "operation",
    group: "failed",
    subject: (unit === null ? undefined : names.units.get(unit)?.name) ?? humanize(operation.kind),
    mono: false,
    place: placeOf(unit, project, names),
    at: operation.createdAt,
    unit,
    project,
    alert: null,
    operation,
  };
};

const WAITED_OUT = /^.+? started without (.+): (?:it was|they were) not ready in time\.$/u;

/** Who a soft timeout started without, as the node named them to this reader, else how many. */
export const startedWithout = (alert: Pick<Alert, "summary" | "detail">): string => {
  const named = WAITED_OUT.exec(alert.summary)?.[1];
  if (named !== undefined) return named;
  const count = alert.detail["dependencies"];
  return typeof count === "number" && count !== 1 ? `${count} dependencies` : "a dependency";
};

/** The rest of a row's one-line title, after its subject. */
export const whatOf = (fault: Fault): string => {
  switch (fault.kind) {
    case "oom":
      return "out of memory";
    case "crash":
      return "crash loop";
    case "backup":
      return "backup failed";
    case "certificate":
      return "certificate failed";
    case "volume":
      return "nearly full";
    case "timeout":
      return `started without ${fault.alert === null ? "a dependency" : startedWithout(fault.alert)}`;
    case "expiring":
      return "expires soon";
    case "expired":
      return "expired";
    case "operation":
      return fault.operation === null
        ? "needs attention"
        : `${humanize(fault.operation.kind).toLowerCase()} needs attention`;
  }
};

/** Rows per group, most severe group first, newest first within each; empty groups left out. */
export const grouped = (faults: ReadonlyArray<Fault>) =>
  GROUPS.flatMap((group) => {
    const rows = faults
      .filter((fault) => fault.group === group)
      .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return rows.length === 0 ? [] : [{ group, rows }];
  });

/** What the bell counts: open alerts nobody acknowledged yet, and stuck operations. */
export const unseen = (faults: ReadonlyArray<Fault>) =>
  faults.filter((fault) => fault.alert === null || fault.alert.acknowledgedAt === null).length;

const isUrgent = (fault: Fault) => fault.group === "halted" && fault.alert?.acknowledgedAt === null;

/** Whether the bell should pulse: a halted server nobody has acknowledged yet. */
export const urgent = (faults: ReadonlyArray<Fault>) => faults.some(isUrgent);

/** Changes whenever a new unacknowledged halted server appears, so a finite ping replays for it. */
export const urgentKey = (faults: ReadonlyArray<Fault>) =>
  faults
    .filter(isUrgent)
    .map((fault) => fault.key)
    .toSorted()
    .join(",");
