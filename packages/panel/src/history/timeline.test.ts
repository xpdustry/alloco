import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import {
  collapse,
  digest,
  groupReading,
  isGroup,
  readingOf,
  summarize,
  type Item,
} from "./timeline.ts";

const start: Schemas["HistoryEntry"] = {
  id: "latest",
  at: "2026-12-11T01:01:00Z",
  organisationId: "org",
  projectId: "project",
  unitId: "server",
  actor: "person:alice",
  actorName: { name: "alice", ownerName: null },
  verb: "unit.start",
  detail: {},
  operationId: null,
};
const stop = {
  ...start,
  id: "older",
  verb: "unit.stop",
  detail: { reason: "Restarting." },
  at: "2026-12-11T01:00:00Z",
};

describe("Activity summary", () => {
  it("joins a restart across pages without changing the audit events", () => {
    const pages = [[start], [stop]];
    expect(summarize(pages.flat()).map(readingOf)).toMatchObject([
      { before: "Requested restart of" },
    ]);
    expect(
      pages
        .flat()
        .map(readingOf)
        .map((reading) => reading.before),
    ).toEqual(["Requested start of", "Requested stop of"]);
  });

  it("keeps the person who created a server and credits alloco with its automatic start", () => {
    const created = { ...stop, verb: "unit.created", operationId: "op", detail: {} };
    const automated = { ...start, actor: "system", actorName: null, operationId: "op" };
    const rows = summarize([automated, created]);
    expect(rows).toMatchObject([{ actor: created.actor, summary: "setup" }]);
    expect(rows.map(readingOf)).toMatchObject([{ before: "Created", after: "with auto-start" }]);
    for (const other of [
      { ...automated, operationId: "other" },
      { ...start, operationId: "op" },
    ]) {
      expect(summarize([other, created])).toHaveLength(2);
    }
    expect(
      summarize([
        { ...automated, operationId: null },
        { ...created, operationId: null },
      ]),
    ).toHaveLength(2);
  });

  it("reports failed starts instead of claiming restart or setup succeeded", () => {
    const failure = {
      ...start,
      id: "err",
      actor: "system",
      actorName: null,
      verb: "unit.start.failed",
      detail: { reason: "Out of memory" },
    };
    const failed = summarize([failure, start, stop]);
    expect(failed.map(readingOf)).toMatchObject([
      { before: "Failed to restart", note: "Out of memory" },
    ]);
    expect(failed[0]?.actor).toBe(start.actor);
    const setup = summarize([
      { ...failure, operationId: "op" },
      { ...start, actor: "system", operationId: "op" },
      { ...stop, verb: "unit.created", operationId: "op" },
    ]);
    expect(setup.map(readingOf)).toMatchObject([
      { after: "but startup failed", note: "Out of memory" },
    ]);
  });

  it("pairs slow restarts even with other servers in between", () => {
    const slow = { ...stop, at: "2026-12-11T00:51:00Z" };
    const other = { ...start, unitId: "other" };
    const rows = summarize([other, start, { ...stop, unitId: "other" }, slow]);
    expect(rows.map((item) => [item.unitId, item.summary])).toEqual([
      ["other", "restart"],
      ["server", "restart"],
    ]);
  });

  it("combines a redeploy with its restart and keeps the image digest and actor", () => {
    const auto = { actor: "system", actorName: null, operationId: "op" };
    const deploy = {
      ...start,
      id: "deploy",
      verb: "unit.redeploy",
      detail: { to: "sha256:0123456789abcdef" },
      operationId: "op",
    };
    const rows = summarize([{ ...start, ...auto }, { ...stop, ...auto }, deploy]);
    expect(rows).toMatchObject([{ actor: start.actor, summary: "redeploy" }]);
    expect(rows.map(readingOf)).toMatchObject([{ note: "0123456789ab" }]);
  });

  it("keeps disk limit details and links planned backup interruptions", () => {
    const auto = { actor: "system", actorName: null };
    const disk = {
      ...start,
      ...auto,
      verb: "unit.stopped.diskLimit",
      detail: { volumes: "database" },
    };
    expect(
      summarize([
        disk,
        { ...stop, ...auto, detail: { reason: "Stopped by alloco: over its disk limit." } },
      ]),
    ).toEqual([disk]);
    expect(
      summarize([
        { ...start, ...auto, operationId: "backup" },
        { ...stop, ...auto, operationId: "backup", detail: { reason: "Stopped for a backup." } },
      ]),
    ).toMatchObject([{ summary: "backup" }]);
  });

  it("never infers a restart from an unrelated stop, a different actor, or an interrupted start", () => {
    for (const previous of [
      { ...stop, detail: {} },
      { ...stop, actor: "token:agent" },
      { ...stop, unitId: "other" },
      { ...stop, at: "2026-12-10T01:00:00Z" },
      { ...stop, operationId: "other" },
    ])
      expect(summarize([start, previous])).toEqual([start, previous]);
    const interrupted = [start, { ...start, id: "failed", verb: "unit.start.failed" }, stop];
    expect(summarize(interrupted)).toEqual(interrupted);
  });
});

const command = (minute: number, over: Partial<Schemas["HistoryEntry"]> = {}) => ({
  ...start,
  id: `exec-${minute}-${over.actor ?? ""}${over.unitId ?? ""}`,
  at: `2026-12-11T01:${String(minute).padStart(2, "0")}:00Z`,
  actor: "token:claude",
  actorName: { name: "claude", ownerName: "alice" },
  verb: "unit.exec",
  detail: { program: "ls", args: 0 },
  ...over,
});

/** Each item as its size: a group's count, or 1. */
const sizes = (items: ReadonlyArray<Item>) =>
  items.map((item) => (isGroup(item) ? item.entries.length : 1));

describe("Agent groups", () => {
  it("collapses one agent repeating an entry on a place, each within five minutes", () => {
    const rows = [command(20), command(16), command(12), command(8), command(2)];
    expect(sizes(collapse(rows, null))).toEqual([4, 1]);
    expect(collapse([command(20), command(15)], null)).toMatchObject([{ kind: "group" }]);
  });

  it("never groups a person's actions, an operation or anything that failed", () => {
    const person = { actor: "person:alice", actorName: { name: "alice", ownerName: null } };
    expect(sizes(collapse([command(3, person), command(2, person)], null))).toEqual([1, 1]);
    const operation = { operationId: "op" };
    expect(sizes(collapse([command(3, operation), command(2, operation)], null))).toEqual([1, 1]);
    const failed = { verb: "unit.start.failed", detail: { reason: "Out of memory" } };
    expect(sizes(collapse([command(3, failed), command(2, failed)], null))).toEqual([1, 1]);
    const restart = summarize([
      { ...start, actor: "token:claude", id: "s2", at: "2026-12-11T01:05:00Z" },
      { ...stop, actor: "token:claude", id: "t2", at: "2026-12-11T01:04:00Z" },
      { ...start, actor: "system", verb: "unit.start.failed", id: "f1" },
      { ...start, actor: "token:claude", id: "s1", at: "2026-12-11T01:01:00Z" },
      { ...stop, actor: "token:claude", id: "t1" },
    ]);
    expect(restart.map((row) => row.failure === undefined)).toEqual([true, false]);
    expect(sizes(collapse(restart, null))).toEqual([1, 1]);
  });

  it("makes one visit of a person's console commands, as the node files them", () => {
    const person = { actor: "person:alice", actorName: { name: "alice", ownerName: null } };
    const sent = (minute: number, over = {}) =>
      command(minute, { ...person, verb: "unit.console.sent", detail: {}, ...over });
    const said = (minute: number, word: string) => sent(minute, { detail: { command: word } });
    const visit = [said(50, "stop"), said(44, "list"), sent(30), sent(10)];
    expect(sizes(collapse(visit, null))).toEqual([3, 1]);
    const [group] = collapse(visit, null);
    if (group === undefined || !isGroup(group)) throw new Error("no group");
    expect(groupReading(group)).toMatchObject({ before: "Sent console commands to", after: "" });
    expect(sizes(collapse([sent(9), sent(4, { actor: "person:bob" })], null))).toEqual([1, 1]);
    // On a short list the visit is one row, while an agent's commands stay one each.
    const listed = digest([said(50, "stop"), said(44, "list"), command(30), command(29)]);
    expect(listed.map((row) => row.verb)).toEqual(["unit.console.sent", "unit.exec", "unit.exec"]);
  });

  it("groups only entries that are the same but for what their verb lets vary", () => {
    const programs = collapse(
      [
        command(3),
        command(2, {
          detail: { program: "cat", args: 2, workdir: "/data", timeoutMs: 5000, envKeys: "A" },
        }),
      ],
      null,
    );
    expect(sizes(programs)).toEqual([2]);
    for (const other of [
      { actor: "token:codex" },
      { unitId: "other" },
      { projectId: "other" },
      { verb: "unit.forward", detail: { port: 25565 } },
      { detail: { program: "ls", args: 0, extra: true } },
    ])
      expect(sizes(collapse([command(3), command(2, other)], null))).toEqual([1, 1]);
    const forward = (port: number, minute: number) =>
      command(minute, { id: `${port}-${minute}`, verb: "unit.forward", detail: { port } });
    expect(sizes(collapse([forward(1, 3), forward(2, 2)], null))).toEqual([1, 1]);
    expect(sizes(collapse([forward(1, 3), forward(1, 2)], null))).toEqual([2]);
    const stopped = (reason: string, minute: number) =>
      command(minute, { id: `${reason}-${minute}`, verb: "unit.stop", detail: { reason } });
    expect(sizes(collapse([stopped("Stopped.", 3), stopped("Other.", 2)], null))).toEqual([1, 1]);
  });

  it("groups only verbs that have a plural", () => {
    const updated = (minute: number) =>
      command(minute, { verb: "person.updated", detail: { personId: "per_1", disabled: true } });
    expect(sizes(collapse([updated(3), updated(2)], null))).toEqual([1, 1]);
    const unknown = (minute: number) => command(minute, { verb: "unit.someday", detail: {} });
    expect(sizes(collapse([unknown(3), unknown(2)], null))).toEqual([1, 1]);
  });

  it("lets other places interleave, but not something else on the same place", () => {
    const elsewhere = { ...start, id: "elsewhere", unitId: "other", at: "2026-12-11T01:02:00Z" };
    expect(sizes(collapse([command(3), elsewhere, command(1)], null))).toEqual([2, 1]);
    const here = { ...elsewhere, unitId: start.unitId };
    expect(sizes(collapse([command(3), here, command(1)], null))).toEqual([1, 1, 1]);
  });

  it("never joins an entry newer than the group's oldest", () => {
    expect(sizes(collapse([command(3), command(1), command(2)], null))).toEqual([2, 1]);
  });

  it("reads in the plural, with how many it holds", () => {
    const [group] = collapse([command(9), command(8), command(7)], "2026-12-11T01:07:00Z");
    if (group === undefined || !isGroup(group)) throw new Error("no group");
    expect(groupReading(group)).toMatchObject({
      before: "Ran 3+ commands in",
      after: "",
      note: null,
    });
    const restarts = summarize([
      { ...start, actor: "token:claude", id: "s2", at: "2026-12-11T01:05:00Z" },
      { ...stop, actor: "token:claude", id: "t2", at: "2026-12-11T01:04:00Z" },
      { ...start, actor: "token:claude", id: "s1" },
      { ...stop, actor: "token:claude", id: "t1" },
    ]);
    const [restart] = collapse(restarts, null);
    if (restart === undefined || !isGroup(restart)) throw new Error("no group");
    expect(groupReading(restart)).toMatchObject({
      before: "Requested restart of",
      beforeLocal: "Requested restart",
      after: "2 times",
    });
  });
});

describe("Whether a group may go on", () => {
  const more = (rows: ReadonlyArray<Schemas["HistoryEntry"]>, edge: string | null) =>
    collapse(summarize(rows), edge).map((item) => (isGroup(item) ? item.more : null));

  it("says so only when the next page could hold more of it", () => {
    expect(more([command(9), command(8)], command(8).at)).toEqual([true]);
    expect(more([command(9), command(8)], null)).toEqual([false]);
    const later = { ...start, id: "later", unitId: "other", at: "2026-12-11T01:02:00Z" };
    expect(more([command(9), command(8), later], later.at)).toEqual([false, null]);
    const between = { ...later, unitId: start.unitId, at: "2026-12-11T01:07:00Z" };
    expect(more([command(9), command(8), between], between.at)).toEqual([false, null]);
  });

  it("judges by the oldest entry loaded, not by what the summary kept", () => {
    // A restart elsewhere folds its stop nine minutes back: the page itself ends there.
    const restart = { ...start, id: "r", unitId: "other", at: "2026-12-11T01:07:00Z" };
    const stopped = { ...stop, id: "t", unitId: "other", at: "2026-12-11T00:58:00Z" };
    expect(more([command(9), command(8), restart, stopped], stopped.at)).toEqual([false, null]);
  });

  it("allows for a start at the edge that the next page may make a restart", () => {
    const agent = { actor: "token:claude", actorName: { name: "claude", ownerName: "alice" } };
    const rows = [
      { ...start, ...agent, id: "s3", at: "2026-12-11T01:09:00Z" },
      { ...stop, ...agent, id: "t3", at: "2026-12-11T01:08:30Z" },
      { ...start, ...agent, id: "s2", at: "2026-12-11T01:08:00Z" },
      { ...stop, ...agent, id: "t2", at: "2026-12-11T01:07:30Z" },
      { ...start, ...agent, id: "s1", at: "2026-12-11T01:07:00Z" },
    ];
    expect(more(rows, "2026-12-11T01:07:00Z")).toEqual([true, null]);
    expect(more(rows, null)).toEqual([false, null]);
    // Someone else's start would not join the agent's restarts.
    const theirs = [...rows.slice(0, 4), { ...start, id: "s1", at: "2026-12-11T01:07:00Z" }];
    expect(more(theirs, "2026-12-11T01:07:00Z")).toEqual([false, null]);
  });
});
