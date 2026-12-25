import { Alerts, Ids } from "@alloco/contract";

import { AT } from "../operations/TestOperations.ts";

export const alertWith = (rest: Partial<Alerts.Alert> = {}): Alerts.Alert => ({
  id: Ids.AlertId.make("alr_3rjwbb"),
  kind: "crash_loop_halted",
  severity: "critical",
  scope: "unit:unt_3rjwbb",
  subject: "unit:unt_3rjwbb",
  summary: "survival keeps crashing: alloco stopped restarting it.",
  detail: { unit: "old-name", crashes: 3 },
  occurrences: 1,
  raisedAt: AT,
  lastRaisedAt: AT,
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  ...rest,
});
