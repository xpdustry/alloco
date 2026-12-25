import { Ids } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { AT } from "../operations/TestOperations.ts";
import {
  draftOf,
  draftProblems,
  hasChanged,
  NEW_POLICY,
  scheduleOf,
  summaryOf,
  tiersIn,
} from "./backupPolicyDraft.ts";
import { filterBackups, statusOf, storageTotal, uploadRefusal } from "./backupWording.ts";
import { backupWith, policyWith, volumeWith } from "./TestBackups.ts";

describe("backup policy drafts", () => {
  it("reads a schedule in the widest whole unit", () => {
    expect(scheduleOf({ last: 1, hourly: 48, weekly: 3 })).toBe(
      "Latest 1 backup, hourly for 2 days, weekly for 3 weeks",
    );
    expect(summaryOf({ hourly: 24, monthly: 12 })).toBe("Every hour, kept for 1 year");
    expect(summaryOf({ last: 3 })).toBe("No scheduled backups");
  });

  it("refuses counts outside 1 to 999", () => {
    expect(tiersIn({ daily: "7", weekly: "4" })).toEqual({ daily: 7, weekly: 4 });
    for (const typed of ["", "0", "1000", "2.5", "x"]) expect(tiersIn({ daily: typed })).toBeNull();
  });

  it("asks for a whole S3 destination and a free name", () => {
    expect(draftProblems({ ...NEW_POLICY, name: "nightly" }, ["nightly"])).toEqual({
      name: "A policy with this name already exists.",
    });
    expect(Object.keys(draftProblems({ ...NEW_POLICY, name: "off-site", kind: "s3" }, []))).toEqual(
      ["integrationId", "bucket"],
    );
  });

  it("sees a change only when the saved policy would differ", () => {
    const saved = draftOf(policyWith());
    expect(hasChanged({ ...saved, name: " nightly ", bucket: "unused" }, saved)).toBe(false);
    expect(hasChanged({ ...saved, tiers: { daily: "8" } }, saved)).toBe(true);
  });
});

describe("backup lists", () => {
  const expired = backupWith({
    id: Ids.BackupId.make("bak_4rjwbb"),
    kind: "export",
    expiresAt: AT,
  });
  const failed = backupWith({ id: Ids.BackupId.make("bak_5rjwbb"), state: "failed" });
  const all = [backupWith(), expired, failed];

  it("filters by use, problem and volume", () => {
    const ids = (filter: string) => filterBackups(all, filter).rows.map(({ id }) => id);
    expect(ids("restore-points")).toEqual(["bak_3rjwbb"]);
    expect(ids("problems")).toEqual(["bak_5rjwbb"]);
    expect(ids("transfers")).toEqual(["bak_4rjwbb"]);
    expect(ids("vol_3rjwbb")).toHaveLength(3);
    expect(ids("vol_9rjwbb")).toEqual([]);
  });

  it("marks an expired transfer and leaves failed archives out of the total", () => {
    expect(statusOf(expired, DateTime.toEpochMillis(AT)).label).toBe("Expired");
    expect(storageTotal(all)).toEqual({ bytes: 4096, rest: " on this node" });
  });

  it("refuses an archive the volume can never hold", () => {
    const volume = volumeWith({ capBytes: 16 * 1024 * 1024 });
    expect(uploadRefusal(volume, { name: "a.zip", size: 0 })).toBe("a.zip is empty.");
    expect(uploadRefusal(volume, { name: "a.zip", size: 17 * 1024 * 1024 })).toBeNull();
    expect(uploadRefusal(volume, { name: "a.zip", size: 18 * 1024 * 1024 })).toContain("larger");
  });
});
