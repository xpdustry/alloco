import { Ids } from "@alloco/contract";
import { describe, expect, it } from "@effect/vitest";

import {
  collapse,
  groupReading,
  isGroup,
  type Item,
  readingOf,
  summarize,
} from "./historyTimeline.ts";
import { agentEntry, entryWith, historyAt } from "./TestHistoryEntries.ts";

const start = entryWith("start2");
const stop = entryWith("stpped", {
  verb: "unit.stop",
  detail: { reason: "Restarting." },
  at: historyAt("01:00:00"),
});
const operationId = Ids.OperationId.make("op_3rjwbb");
const system = { actor: "system", actorName: null } as const;

const sizes = (items: ReadonlyArray<Item>) =>
  items.map((item) => (isGroup(item) ? item.entries.length : 1));

describe("summarize", () => {
  it("joins a stop and the start after it into one restart", () => {
    expect(summarize([start, stop]).map(readingOf)).toMatchObject([
      { before: "Requested restart of" },
    ]);
  });

  it("credits a server's automatic first start to the person who created it", () => {
    const created = { ...stop, verb: "unit.created", detail: {}, operationId };
    const [row, ...rest] = summarize([{ ...start, ...system, operationId }, created]);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ actor: created.actor, summary: "setup" });
  });

  it("reports a failed restart and why it failed", () => {
    const failure = entryWith("fa1ed0", {
      ...system,
      verb: "unit.start.failed",
      detail: { reason: "Out of memory" },
    });
    expect(summarize([failure, start, stop]).map(readingOf)).toMatchObject([
      { before: "Failed to restart", note: "Out of memory" },
    ]);
  });

  it("keeps an unrelated stop apart", () => {
    for (const previous of [
      { ...stop, detail: {} },
      { ...stop, actor: "system" as const },
      { ...stop, unitId: Ids.UnitId.make("unt_4rjwbb") },
      { ...stop, at: historyAt("00:40:00") },
    ])
      expect(summarize([start, previous])).toEqual([start, previous]);
  });
});

describe("collapse", () => {
  it("groups what an agent repeats within five minutes", () => {
    const rows = [
      agentEntry("aaaaaa", "01:20:00"),
      agentEntry("bbbbbb", "01:16:00"),
      agentEntry("cccccc", "01:02:00"),
    ];
    expect(sizes(collapse(rows, null))).toEqual([2, 1]);
  });

  it("keeps a person's actions and operations one line each", () => {
    const person = { actor: start.actor, actorName: start.actorName };
    for (const rest of [person, { operationId }])
      expect(
        sizes(
          collapse(
            [agentEntry("aaaaaa", "01:03:00", rest), agentEntry("bbbbbb", "01:02:00", rest)],
            null,
          ),
        ),
      ).toEqual([1, 1]);
  });

  it("says when the next page may hold more of a group", () => {
    const rows = [agentEntry("aaaaaa", "01:09:00"), agentEntry("bbbbbb", "01:08:00")];
    const readings = [historyAt("01:08:00"), null].map((edge) =>
      collapse(rows, edge).map((item) => (isGroup(item) ? groupReading(item).before : null)),
    );
    expect(readings).toEqual([["Ran 2+ commands in"], ["Ran 2 commands in"]]);
  });
});
