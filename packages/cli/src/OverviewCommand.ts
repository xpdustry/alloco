/** `alloco overview`: what alloco_overview answers, so finding an ID takes one command, not three. */
import { OverviewQuery } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";

import * as Calls from "./ApiCalls.ts";
import * as Render from "./CliRender.ts";

type Overview = typeof OverviewQuery.Overview.Type;
type Unit = Overview["organisations"][number]["projects"][number]["units"][number];

/** Where a server is, and where it was asked to be when that differs, with why. */
const stateOf = (unit: Unit) => {
  const state = Render.orDash(unit.observedState);
  const wanted =
    unit.observedState === unit.wantedState ? state : `${state}, wants ${unit.wantedState}`;
  return unit.cause === null ? wanted : `${wanted}: ${unit.cause}`;
};

const operationsLine = (label: string, operations: Overview["running"]) =>
  operations.length === 0
    ? []
    : [
        `${label}: ${Arr.join(
          Arr.map(operations, (operation) => `${operation.id} (${operation.kind})`),
          ", ",
        )}`,
      ];

/** One line per organisation, project and server, indented under each other: grep a name, read its ID. */
const showOverview = Render.answer(OverviewQuery.Overview, (overview) => [
  ...Arr.flatMap(overview.organisations, (org) => [
    `${org.id}  ${org.name}${org.recipePolicy.recipesOnly ? "  (recipes only)" : ""}`,
    ...Arr.flatMap(org.projects, (project) => [
      `  ${project.id}  ${project.name}`,
      ...Arr.map(
        Render.table(
          ["UNIT", "NAME", "KIND", "STATE"],
          Arr.map(project.units, (unit) => [unit.id, unit.name, unit.kind, stateOf(unit)]),
          "(no servers)",
        ),
        (line) => `    ${line}`,
      ),
    ]),
  ]),
  ...(overview.organisations.length === 0 ? ["(no organisations)"] : []),
  ...operationsLine("needs attention", overview.needsAttention),
  ...operationsLine("running", overview.running),
  ...(overview.openAlerts === null || overview.openAlerts.count === 0
    ? []
    : [
        `open alerts: ${overview.openAlerts.count}${overview.openAlerts.more ? "+" : ""}, ${overview.openAlerts.critical} critical (alloco alert list)`,
      ]),
]);

export const overview = Command.make("overview", {}, () =>
  Calls.read((api) => OverviewQuery.overview(api), showOverview),
).pipe(
  Command.withDescription(
    "List every organisation, project and server you can see with their IDs and states, then operations that run or need attention and open alerts",
  ),
);
