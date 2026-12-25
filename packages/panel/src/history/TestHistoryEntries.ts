import { type History, Ids } from "@alloco/contract";
import * as DateTime from "effect/DateTime";

const SERVER = Ids.UnitId.make("unt_3rjwbb");

export const historyAt = (clock: string) => DateTime.makeUnsafe(`2026-12-11T${clock}Z`);

export const entryWith = (
  id: string,
  rest: Partial<History.HistoryEntry> = {},
): History.HistoryEntry => ({
  id: Ids.HistoryEntryId.make(`aud_${id}`),
  at: historyAt("01:01:00"),
  organisationId: Ids.OrgId.make("org_3rjwbb"),
  projectId: Ids.ProjectId.make("prj_3rjwbb"),
  unitId: SERVER,
  actor: "person:per_3rjwbb",
  actorName: { name: "alice", ownerName: null },
  verb: "unit.start",
  detail: {},
  operationId: null,
  ...rest,
});

export const agentEntry = (
  id: string,
  clock: string,
  rest: Partial<History.HistoryEntry> = {},
): History.HistoryEntry =>
  entryWith(id, {
    at: historyAt(clock),
    actor: "token:tok_3rjwbb",
    actorName: { name: "claude", ownerName: "alice" },
    verb: "unit.exec",
    detail: { program: "ls", args: 0 },
    ...rest,
  });
