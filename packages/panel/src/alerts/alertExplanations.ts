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
      return `Crashed ${times(count)}, so Alloco stopped restarting it. Check its logs before starting it again.`;
    }
    case "backup_failed":
      return `${BACKUP_KINDS[text(alert.detail["kind"]) ?? ""] ?? "Backup"} failed. This clears once a backup succeeds.`;
    case "certificate_failed":
      return "Browsers may refuse to open it over HTTPS. Alloco keeps trying, but check its DNS settings.";
    case "volume_near_full":
      return "If it hits its disk or file limit, servers using it can fail to save or stop. Delete files or raise its disk limit until it is less than 85% full.";
    case "ready_timeout": {
      const probe = text(alert.detail["probe"]);
      return probe === null
        ? "The server runs, but did not become ready in time. Check its logs."
        : `${probe} The server runs, so check its logs.`;
    }
    case "deploy_rolled_back":
      return `The new image ${text(alert.detail["why"]) ?? "failed"}, so Alloco put the previous one back. Volumes keep what the new image wrote. This clears at the next deploy.`;
    case "dependency_ready_timeout": {
      const who = startedWithout(alert);
      const count = alert.detail["dependencies"];
      const many = typeof count === "number" && count > 1;
      return `${subject} started anyway because ${who} ${many ? "were" : "was"} not ready in time. This clears once ${many ? "they are" : "it is"} ready.`;
    }
    case "token_expiring":
      return `Expires${Option.getOrElse(expiry(alert), () => " soon")}. Extend it in your account, or create another and revoke this one.`;
    case "token_expired":
      return `Expired${Option.getOrElse(expiry(alert), () => "")}, so whatever used it can no longer sign in. Create another in your account, then revoke this one.`;
  }
};
