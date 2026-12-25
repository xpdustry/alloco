import { History, type HistoryVerbs, Ids, Runtime } from "@alloco/contract";
import * as Schema from "effect/Schema";

import type { Places } from "../operations/placeChoices.ts";
import type { SelectOption } from "../ui/SelectField.ts";

export const ActivityFilters = Schema.Struct({
  project: Schema.NullOr(Ids.ProjectId),
  server: Schema.NullOr(Ids.UnitId),
  category: Schema.NullOr(History.HistoryCategory),
  person: Schema.NullOr(Ids.PersonId),
  grouped: Schema.Boolean,
});
export type ActivityFilters = typeof ActivityFilters.Type;

export const NO_FILTERS: ActivityFilters = {
  project: null,
  server: null,
  category: null,
  person: null,
  grouped: true,
};

const CATEGORY_LABELS: Readonly<Record<HistoryVerbs.Category, string>> = {
  servers: "Server lifecycle",
  failures: "Problems",
  commands: "Commands",
  projects: "Projects",
  domains: "Domains",
  access: "Access",
  storage: "Storage",
  system: "System",
};

const categoriesFor = (scope: string): ReadonlyArray<HistoryVerbs.Category> => {
  if (scope === "node") return ["access", "domains", "storage", "system"];
  if (scope.startsWith("unit:"))
    return ["servers", "failures", "commands", "domains", "access", "system"];
  return ["servers", "failures", "commands", "projects", "domains", "access", "storage", "system"];
};

export const targetOf = (
  scope: Runtime.Place,
  { server, project }: Pick<ActivityFilters, "server" | "project">,
): Runtime.Place => {
  if (server !== null) return `unit:${server}`;
  return project === null ? scope : `project:${project}`;
};

/** A narrower place may not have the chosen kind of event. */
export const settled = (scope: Runtime.Place, filters: ActivityFilters): ActivityFilters =>
  filters.category === null || categoriesFor(targetOf(scope, filters)).includes(filters.category)
    ? filters
    : { ...filters, category: null };

export const countOf = ({ project, server, category, person, grouped }: ActivityFilters) =>
  [project, server, category, person].filter((each) => each !== null).length + (grouped ? 0 : 1);

export const categoryOptions = (target: Runtime.Place): ReadonlyArray<SelectOption> => [
  { value: "", label: "All types" },
  ...categoriesFor(target).map((value) => ({ value, label: CATEGORY_LABELS[value] })),
];

const within = ({ known }: Places, scope: Runtime.Place) =>
  known.filter(({ org, project }) => scope === `org:${org}` || scope === `project:${project}`);

export const projectOptions = (
  places: Places,
  scope: Runtime.Place,
): ReadonlyArray<SelectOption> => [
  { value: "", label: "All projects" },
  ...within(places, scope)
    .filter(({ kind }) => kind === "Project")
    .map(({ id, name }) => ({ value: id, label: name })),
];

export const serverOptions = (
  places: Places,
  scope: Runtime.Place,
  project: Ids.ProjectId | null,
): ReadonlyArray<SelectOption> => {
  const near = within(places, scope);
  const names = new Map(near.map(({ id, name }) => [id, name]));
  const isGrouped = scope.startsWith("org:") && project === null;
  return [
    { value: "", label: "All servers" },
    ...near
      .filter((each) => each.kind === "Server" && (project === null || each.project === project))
      .map(({ id, name, project: owner }) => {
        const group = isGrouped && owner !== null ? names.get(owner) : undefined;
        return { value: id, label: name, ...(group === undefined ? {} : { group }) };
      }),
  ];
};
