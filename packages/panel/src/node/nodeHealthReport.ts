import type { Catalog, Gateway, System } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Str from "effect/String";

import type { Tone } from "../ui/Badge.ts";
import { plural } from "../ui/format.ts";
import { type IconName } from "../ui/Icons.ts";

type Check = Catalog.NodeHealthCheck;
type Update = System.SystemUpdateStatus;

export const HEALTH_LOOKS = {
  degraded: { icon: "alert", tint: "text-warning-foreground", word: "Using fallback" },
  report: { icon: "info", tint: "text-info-foreground", word: "Needs attention" },
  pass: { icon: "check", tint: "text-success", word: "Passed" },
  unknown: { icon: "history", tint: "text-muted-foreground", word: "Needs recheck" },
} as const satisfies Record<
  Catalog.HealthStatus,
  { readonly icon: IconName; readonly tint: string; readonly word: string }
>;

const UPDATED: Readonly<Record<System.SystemUpdateStage, string>> = {
  running: "Updating to",
  rolling_back: "Rolling back the update to",
  awaiting_previous: "Restoring the release before",
  rolled_back: "Rolled back the update to",
  done: "Updated to",
};

const RESTARTED: Readonly<Record<System.SystemUpdateStage, string>> = {
  running: "Restarting Alloco",
  rolling_back: "Rolling back the restart",
  awaiting_previous: "Bringing Alloco back as it ran before the restart",
  rolled_back: "Rolled back the restart",
  done: "Restarted Alloco",
};

const updateLabel = (
  { needsRecovery }: Pick<Update, "needsRecovery">,
  { kind, stage, targetVersion }: System.SystemUpdateRecord,
) => {
  if (kind === "restart") return needsRecovery ? "Interrupted restart" : RESTARTED[stage];
  return `${needsRecovery ? "Interrupted update to" : UPDATED[stage]} ${targetVersion}`;
};

const withLatestUpdate = (checks: ReadonlyArray<Check>, update: Update | null) => {
  const record = update?.record ?? null;
  if (update === null || record === null) return checks;
  const recovers = update.needsRecovery;
  return checks.map((check): Check => {
    if (check.id !== "last-update") return check;
    if (recovers) return { ...check, status: "degraded", title: updateLabel(update, record) };
    return record.stage === "done"
      ? { ...check, status: "pass", title: updateLabel(update, record), found: "" }
      : check;
  });
};

export const countChecks = (count: number) => (count === 1 ? "1 check" : `${count} checks`);

const verdictOf = (broken: number, notes: number, unknown: number, passed: number) => {
  if (broken > 0) return `${plural(broken, "thing")} to fix`;
  if (unknown > 0) return `${countChecks(unknown)} ${unknown === 1 ? "is" : "are"} out of date`;
  if (notes > 0) return "Nothing is broken";
  return passed === 0 ? "Not checked yet" : "Everything is fine";
};

export const healthSummaryOf = (listed: ReadonlyArray<Check>, update: Update | null) => {
  const checks = withLatestUpdate(listed, update);
  const broken = checks.filter(({ status }) => status === "degraded");
  const notes = checks.filter(({ status }) => status === "report");
  const unknown = checks.filter(({ status }) => status === "unknown");
  const passed = checks.filter(({ status }) => status === "pass");
  const [first, ...rest] = listed.map(({ ranAt }) => ranAt);
  return {
    broken,
    notes,
    unknown,
    passed,
    total: checks.length,
    verdict: verdictOf(broken.length, notes.length, unknown.length, passed.length),
    oldest: first === undefined ? null : rest.reduce(DateTime.min, first),
  };
};

export const isDetached = (
  gateway: Gateway.GatewayStatus,
  container: System.GatewayContainer | null,
) =>
  container?.state === "unmanaged" &&
  gateway.lastAppliedAt === null &&
  (gateway.lastError === null || gateway.lastError.tag === "CaddyOffline");

export const syncOf = (
  gateway: Gateway.GatewayStatus,
  detached: boolean,
): { readonly tone: Tone; readonly label: string } => {
  if (detached) return { tone: "idle", label: "Not connected" };
  if (gateway.state === "unreachable") return { tone: "danger", label: "Unreachable" };
  if (gateway.state === "rejected") return { tone: "danger", label: "Rejected" };
  if (gateway.desiredRevision === gateway.appliedRevision) return { tone: "ok", label: "In sync" };
  return gateway.lastError === null
    ? { tone: "busy", label: "Pushing" }
    : { tone: "danger", label: "Push failed" };
};

const FAILURES = new Map([
  ["CaddyOffline", "Gateway unreachable"],
  ["CaddyRejected", "Gateway rejected the configuration"],
  ["CaddyError", "Gateway error"],
  ["GatewayNotOurs", "Another installation's gateway answered"],
]);

export const gatewayFailure = (tag: string) => FAILURES.get(tag) ?? "Gateway push failed";

export const asSentence = (detail: string) => {
  const text = Str.capitalize(detail.trim());
  return Str.isEmpty(text) || /[.!?]$/u.test(text) ? text : `${text}.`;
};

export const NOT_SYNCED: Readonly<Record<Exclude<Gateway.GatewayState, "synced">, string>> = {
  unreachable: "Gateway still unreachable",
  rejected: "Gateway still rejects the configuration",
  pending: "Gateway configuration not applied yet",
};
