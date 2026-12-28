import type { Alerts } from "@alloco/contract";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { dateAndTime } from "../operations/timeWording.ts";
import { startedWithout } from "./faultSummary.ts";

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);

const BACKUP_KINDS: Readonly<Record<string, string>> = {
  scheduled: "Scheduled backup",
  manual: "Manual backup",
};

const expiry = (alert: Alerts.Alert) =>
  Option.fromNullishOr(text(alert.detail["expiresAt"])).pipe(
    Option.flatMap(DateTime.make),
    Option.map((at) => ` ${dateAndTime(at)}`),
  );

export const explanationOf = (alert: Alerts.Alert, subject: string): string => {
  switch (alert.kind) {
    case "master_key_not_backed_up":
      return "Without the master key, a restored database cannot decrypt its secrets.";
    case "crash_loop_halted": {
      const crashes = alert.detail["crashes"];
      const count = typeof crashes === "number" ? crashes : alert.occurrences;
      return `Crashed ${times(count)}. Auto-restart is paused.`;
    }
    case "backup_failed":
      return `${BACKUP_KINDS[text(alert.detail["kind"]) ?? ""] ?? "Backup"} failed.`;
    case "certificate_failed": {
      const reason = text(alert.detail["reason"]) ?? alert.summary.replace(/\.+$/u, "");
      return `${reason}. Check DNS records and retry.`;
    }
    case "volume_near_full":
      return "Close to its disk or file limit. Once it is full, servers using it can fail to save or stop. Delete files or raise the limit, and this clears within a few minutes.";
    case "ready_timeout": {
      const probe = text(alert.detail["probe"]);
      return `Runs, but did not become ready in time.${probe === null ? "" : ` ${probe}`} Read its logs. If a deploy caused this, you can undo it.`;
    }
    case "dependency_ready_timeout": {
      const who = startedWithout(alert);
      const count = alert.detail["dependencies"];
      const many = typeof count === "number" && count > 1;
      return `${who.charAt(0).toUpperCase()}${who.slice(1)} ${many ? "were" : "was"} not ready in time, so ${subject} started anyway. This clears automatically once ${many ? "they are" : "it is"} ready.`;
    }
    case "token_expiring":
      return `Expires${Option.getOrElse(expiry(alert), () => " soon")}. Extend it, or create another and revoke this one.`;
    case "token_expired":
      return `Expired${Option.getOrElse(expiry(alert), () => "")}. Whatever used it can no longer sign in. Create another and revoke this one.`;
  }
};
