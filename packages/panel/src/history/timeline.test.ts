import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client.ts";
import { readingOf, summarize } from "./timeline.ts";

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
