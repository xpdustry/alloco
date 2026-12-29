import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";

import { prunable } from "./BackupRetention.ts";

const taken = (at: string, seq: number, saveUnconfirmed = false) => ({
  id: Ids.BackupId.make(`bak_00000${seq}`),
  seq,
  createdAt: DateTime.makeUnsafe(at),
  saveUnconfirmed,
});

/** Newest first. 2026-03-01 was a Sunday. */
const BACKUPS = [
  taken("2026-03-02T10:30:00Z", 7),
  taken("2026-03-02T10:00:00Z", 6),
  taken("2026-03-02T09:59:00Z", 5),
  taken("2026-03-01T23:00:00Z", 4),
  taken("2026-02-23T12:00:00Z", 3),
  taken("2026-02-22T12:00:00Z", 2),
  taken("2026-01-31T12:00:00Z", 1),
];

describe("backup retention", () => {
  it.each([
    { tiers: { last: 2 }, kept: [7, 6] },
    { tiers: { hourly: 2 }, kept: [7, 5] },
    { tiers: { daily: 2 }, kept: [7, 4] },
    { tiers: { weekly: 3 }, kept: [7, 4, 2] },
    { tiers: { monthly: 3 }, kept: [7, 3, 1] },
    { tiers: { last: 1, daily: 2, monthly: 2 }, kept: [7, 4, 3] },
    { tiers: { daily: 0 }, kept: [7, 6, 5, 4, 3, 2, 1] },
    { tiers: {}, kept: [7, 6, 5, 4, 3, 2, 1] },
  ])("keeps the newest of each period $tiers asks for", ({ tiers, kept }) => {
    const gone = Arr.map(prunable(BACKUPS, tiers), ({ seq }) => seq);
    assert.sameMembers([...gone, ...kept], [7, 6, 5, 4, 3, 2, 1]);
  });

  it("keeps the newest backup whose saves were confirmed, whatever came after it", () => {
    const unsure = Arr.map([10, 9, 8], (seq) => taken("2026-03-03T00:00:00Z", seq, true));
    const gone = Arr.map(prunable([...unsure, ...BACKUPS], { last: 1 }), ({ seq }) => seq);
    assert.deepStrictEqual(gone, [9, 8, 6, 5, 4, 3, 2, 1]);
  });
});
