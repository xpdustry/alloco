import type { Alerts } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

import { humanize } from "../operations/operationWording.ts";
import { placeById, placeName, type Places } from "../operations/placeChoices.ts";
import type { IconName } from "../ui/Icons.ts";

type Alert = Alerts.Alert;

export type FaultGroup = "recovery" | "halted" | "failed" | "tokens" | "full" | "timeout";

const GROUPS: ReadonlyArray<FaultGroup> = [
  "recovery",
  "halted",
  "failed",
  "tokens",
  "full",
  "timeout",
];

export const GROUP_LABELS: Readonly<Record<FaultGroup, string>> = {
  recovery: "Recovery",
  halted: "Halted",
  failed: "Failed",
  tokens: "Agent tokens",
  full: "Nearly full",
  timeout: "Timed out",
};

interface FaultLook {
  readonly group: FaultGroup;
  readonly icon: IconName;
}

const LOOKS: Readonly<Record<Alerts.AlertKind, FaultLook>> = {
  master_key_not_backed_up: { group: "recovery", icon: "key" },
  crash_loop_halted: { group: "halted", icon: "halted" },
  backup_failed: { group: "failed", icon: "storage" },
  certificate_failed: { group: "failed", icon: "shield" },
  volume_near_full: { group: "full", icon: "storage" },
  ready_timeout: { group: "timeout", icon: "clock" },
  dependency_ready_timeout: { group: "timeout", icon: "clock" },
  deploy_rolled_back: { group: "failed", icon: "package" },
  token_expiring: { group: "tokens", icon: "key" },
  token_expired: { group: "tokens", icon: "key" },
};

export interface Fault {
  readonly key: string;
  readonly group: FaultGroup;
  readonly icon: IconName;
  readonly subject: string;
  readonly what: string;
  readonly place: string | null;
  readonly at: DateTime.Utc;
  readonly severity: Alerts.AlertSeverity;
  readonly alert: Alert | null;
  readonly operation: Alerts.NotificationOperation | null;
}

const after = (prefix: string, value: string) =>
  value.startsWith(prefix) ? value.slice(prefix.length) : null;

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

export const unitOf = (alert: Pick<Alert, "subject" | "scope">) =>
  after("unit:", alert.subject) ?? after("unit:", alert.scope);

const projectNameOf = (scope: string, places: Places) => {
  const id = scope.slice(scope.indexOf(":") + 1);
  const project = placeById(places, id)?.project ?? null;
  return project === null ? null : (placeById(places, project)?.name ?? null);
};

const WAITED_OUT = /^.+? started without (.+): (?:it was|they were) not ready in time\.$/u;

export const startedWithout = (alert: Pick<Alert, "summary" | "detail">): string => {
  const named = WAITED_OUT.exec(alert.summary)?.[1];
  if (named !== undefined) return named;
  const count = alert.detail["dependencies"];
  return typeof count === "number" && count !== 1 ? `${count} dependencies` : "a dependency";
};

const subjectOf = (alert: Alert, places: Places): string => {
  switch (alert.kind) {
    case "master_key_not_backed_up":
      return "Master key";
    case "certificate_failed":
      return after("domain:", alert.subject) ?? alert.subject;
    case "backup_failed":
    case "volume_near_full":
      return text(alert.detail["volume"]) ?? "A volume";
    case "token_expiring":
    case "token_expired":
      return text(alert.detail["token"]) ?? "An agent token";
    case "crash_loop_halted":
    case "ready_timeout":
    case "deploy_rolled_back":
    case "dependency_ready_timeout": {
      const unit = unitOf(alert);
      const known = unit === null ? null : placeById(places, unit);
      return known?.name ?? text(alert.detail["unit"]) ?? "A server";
    }
  }
};

const whatOf = (alert: Alert): string => {
  switch (alert.kind) {
    case "master_key_not_backed_up":
      return "not backed up";
    case "crash_loop_halted":
      return "keeps crashing";
    case "backup_failed":
      return "backup failed";
    case "certificate_failed":
      return "certificate failed";
    case "volume_near_full":
      return "nearly full";
    case "ready_timeout":
      return "not ready in time";
    case "deploy_rolled_back":
      return "deploy rolled back";
    case "dependency_ready_timeout":
      return `started without ${startedWithout(alert)}`;
    case "token_expiring":
      return "expires soon";
    case "token_expired":
      return "expired";
  }
};

const placeOf = (alert: Alert, places: Places) => {
  if (alert.scope.startsWith("person:")) return "Your account";
  if (alert.kind === "certificate_failed" || alert.scope === "node")
    return placeName(places, alert.scope);
  return projectNameOf(alert.scope, places);
};

export const alertFault = (alert: Alert, places: Places): Fault => ({
  key: alert.id,
  ...LOOKS[alert.kind],
  subject: subjectOf(alert, places),
  what: whatOf(alert),
  place: placeOf(alert, places),
  at: alert.lastRaisedAt,
  severity: alert.severity,
  alert,
  operation: null,
});

export const operationFault = (operation: Alerts.NotificationOperation, places: Places): Fault => {
  const unit = after("unit:", operation.scope);
  const server = unit === null ? null : placeById(places, unit);
  const kind = humanize(operation.kind);
  return {
    key: operation.id,
    group: "failed",
    icon: "alert",
    subject: server?.name ?? kind,
    what: server === null ? "needs attention" : `${kind.toLowerCase()} needs attention`,
    place: projectNameOf(operation.scope, places),
    at: operation.createdAt,
    severity: "critical",
    alert: null,
    operation,
  };
};

export const grouped = (faults: ReadonlyArray<Fault>) =>
  GROUPS.flatMap((group) => {
    const rows = faults
      .filter((fault) => fault.group === group)
      .toSorted((a, b) => DateTime.toEpochMillis(b.at) - DateTime.toEpochMillis(a.at));
    return rows.length === 0 ? [] : [{ group, rows }];
  });

/** A new unacknowledged critical notification replays the bell animation. */
export const urgentKeyOf = ({
  alerts,
  operations,
}: Pick<Alerts.Notifications, "alerts" | "operations">) =>
  [
    ...alerts.filter(
      ({ severity, acknowledgedAt }) => severity === "critical" && acknowledgedAt === null,
    ),
    ...operations,
  ]
    .map(({ id }) => id)
    .toSorted()
    .join(",");
