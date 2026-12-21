import { useQueries, useQuery } from "@tanstack/react-query";

import { orgsQuery, projectsQuery, unitQuery, unitsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { OrgMark } from "../navigation/OrgMark.tsx";
import type { OptionGroup, Options } from "../ui/options.ts";

export function OrgName({ org }: { readonly org: string }) {
  const orgs = useQuery(orgsQuery);
  const name = orgs.data?.organisations.find((each) => each.id === org)?.name;
  if (name === undefined) {
    return (
      <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        <span>Another organisation</span>
        <span className="font-mono text-xs wrap-anywhere text-muted-foreground">{org}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <OrgMark id={org} name={name} size="sm" />
      <span className="min-w-0 break-words desk:truncate">{name}</span>
    </span>
  );
}

const partsOf = (scope: string) => {
  const at = scope.indexOf(":");
  return { kind: scope.slice(0, at), id: scope.slice(at + 1) };
};

function ProjectName({ org, project }: { readonly org: string; readonly project: string }) {
  const projects = useQuery(projectsQuery(org));
  const name = projects.data?.projects.find((each) => each.id === project)?.name;
  return name === undefined ? <span className="font-mono text-xs">{project}</span> : name;
}

function UnitName({ unit }: { readonly unit: string }) {
  const snapshot = useQuery({ ...unitQuery(unit), retry: false });
  const name = snapshot.data?.unit.name;
  return name === undefined ? <span className="font-mono text-xs">{unit}</span> : name;
}

export function ScopeName({
  org,
  scope,
  plain = false,
  wrap = false,
}: {
  readonly org: string;
  readonly scope: string;
  readonly plain?: boolean;
  readonly wrap?: boolean;
}) {
  const { kind, id } = partsOf(scope);
  if (scope === "node") return <span>{plain ? "the whole node" : "Whole node"}</span>;
  if (kind === "org") {
    return id === org ? (
      <span>{plain ? "the entire organisation" : "Entire organisation"}</span>
    ) : (
      <span className="font-mono text-xs">{id}</span>
    );
  }
  return (
    <span className="flex min-w-0 items-center gap-1">
      {plain ? null : (
        <span className="shrink-0 text-muted-foreground">
          {kind === "project" ? "Project" : "Server"}
        </span>
      )}
      <span className={wrap ? "min-w-0 wrap-anywhere" : "truncate text-foreground/90"}>
        {kind === "project" ? <ProjectName org={org} project={id} /> : <UnitName unit={id} />}
      </span>
    </span>
  );
}

const serverGroupOf = (
  project: Schemas["Project"],
  units: ReadonlyArray<Schemas["Unit"]>,
): ReadonlyArray<OptionGroup> =>
  units.length === 0
    ? []
    : [
        {
          group: `Servers in ${project.name}`,
          options: units.map((unit) => ({
            value: `unit:${unit.id}`,
            label: `${project.name} › ${unit.name}`,
          })),
        },
      ];

export const useScopeOptions = (org: string): Options => {
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- a picker offers the places it could read; the organisation itself is always there.
  const projects = useQuery(projectsQuery(org)).data?.projects ?? [];
  const units = useQueries({ queries: projects.map((project) => unitsQuery(project.id)) });
  return [
    { value: `org:${org}`, label: "Entire organisation" },
    ...(projects.length === 0
      ? []
      : [
          {
            group: "Projects",
            options: projects.map((project) => ({
              value: `project:${project.id}`,
              label: project.name,
            })),
          },
        ]),
    ...projects.flatMap((project, index) =>
      // oxlint-disable-next-line alloco/no-empty-query-fallback -- as above: a project whose servers could not be read is still offered itself.
      serverGroupOf(project, units[index]?.data?.units ?? []),
    ),
  ];
};
