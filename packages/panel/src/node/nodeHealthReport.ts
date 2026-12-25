import type { Catalog, Gateway, System } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Str from "effect/String";

import type { Tone } from "../ui/Badge.ts";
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
  running: "Restarting alloco",
  rolling_back: "Rolling back the restart",
  awaiting_previous: "Bringing alloco back as it ran before the restart",
  rolled_back: "Rolled back the restart",
  done: "Restarted alloco",
};

export const updateLabel = (
  { needsRecovery }: Pick<Update, "needsRecovery">,
  { kind, stage, targetVersion }: System.SystemUpdateRecord,
) => {
  if (kind === "restart") return needsRecovery ? "Interrupted restart" : RESTARTED[stage];
  return `${needsRecovery ? "Interrupted update to" : UPDATED[stage]} ${targetVersion}`;
};

export const LAST_UPDATE = "last-update";

const withLatestUpdate = (checks: ReadonlyArray<Check>, update: Update | null) => {
  const record = update?.record ?? null;
  if (update === null || record === null) return checks;
  if (record.stage !== "done" || update.needsRecovery) return checks;
  return checks.map((check): Check =>
    check.id === LAST_UPDATE
      ? { ...check, status: "pass", found: updateLabel(update, record) }
      : check,
  );
};

export const countChecks = (count: number) => (count === 1 ? "1 check" : `${count} checks`);

const verdictOf = (problems: number, unknown: number, passed: number) => {
  if (problems > 0)
    return {
      tone: "warn",
      icon: "alert",
      words: `${countChecks(problems)} ${problems === 1 ? "needs" : "need"} a look`,
    } as const;
  if (unknown > 0)
    return {
      tone: "idle",
      icon: "history",
      words: `${countChecks(unknown)} ${unknown === 1 ? "is" : "are"} out of date`,
    } as const;
  return passed === 0
    ? ({ tone: "idle", icon: "history", words: "Not checked yet" } as const)
    : ({ tone: "ok", icon: "check", words: "Everything is fine" } as const);
};

export const healthSummaryOf = (listed: ReadonlyArray<Check>, update: Update | null) => {
  const checks = withLatestUpdate(listed, update);
  const problems = checks.filter(({ status }) => status === "report" || status === "degraded");
  const unknown = checks.filter(({ status }) => status === "unknown");
  const passed = checks.filter(({ status }) => status === "pass");
  const [first, ...rest] = listed.map(({ ranAt }) => ranAt);
  return {
    problems,
    unknown,
    passed,
    total: checks.length,
    verdict: verdictOf(problems.length, unknown.length, passed.length),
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
