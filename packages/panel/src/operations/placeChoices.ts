import type { Access, Catalog, Runtime } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";

import { ListOrganisations, ListProjects, ListUnits } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetMe } from "../api/session.ts";

type Read<A> = AsyncResult.AsyncResult<A, unknown>;
type OrganisationsRead = Read<{ readonly organisations: ReadonlyArray<Access.Organisation> }>;
type ProjectsRead = ReadonlyArray<{
  readonly result: Read<{ readonly projects: ReadonlyArray<Catalog.Project> }>;
}>;
type UnitsRead = ReadonlyArray<{
  readonly result: Read<{ readonly units: ReadonlyArray<Catalog.Unit> }>;
}>;

export const placeQueries = {
  me: { query: GetMe, args: () => ({}) },
  orgs: { query: ListOrganisations, args: () => ({}) },
  projects: {
    queryMany: ListProjects,
    args: ({ queries }: { readonly queries: { readonly orgs: OrganisationsRead } }) =>
      retainedQueryValue(queries.orgs)?.organisations.map(({ id }) => ({
        params: { orgId: id },
      })) ?? [],
  },
  units: {
    queryMany: ListUnits,
    args: ({ queries }: { readonly queries: { readonly projects: ProjectsRead } }) =>
      queries.projects.flatMap(
        ({ result }) =>
          retainedQueryValue(result)?.projects.map(({ id }) => ({ params: { projectId: id } })) ??
          [],
      ),
  },
} as const;

interface KnownPlace {
  readonly place: Runtime.Place;
  readonly kind: "Organisation" | "Project" | "Server";
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly org: string | null;
}

export interface Places {
  readonly node: boolean;
  readonly organisationsAnswered: boolean;
  readonly known: ReadonlyArray<KnownPlace>;
}

export const placesOf = (reads: {
  readonly me: Read<Pick<typeof Access.Me.Type, "node">>;
  readonly orgs: OrganisationsRead;
  readonly projects: ProjectsRead;
  readonly units: UnitsRead;
}): Places => {
  const orgs = (retainedQueryValue(reads.orgs)?.organisations ?? []).map(
    ({ id, name }): KnownPlace => ({
      place: `org:${id}`,
      kind: "Organisation",
      id,
      name,
      project: null,
      org: id,
    }),
  );
  const projects = reads.projects
    .flatMap(({ result }) => retainedQueryValue(result)?.projects ?? [])
    .map(({ id, name, organisationId }): KnownPlace => ({
      place: `project:${id}`,
      kind: "Project",
      id,
      name,
      project: id,
      org: organisationId,
    }));
  const units = reads.units
    .flatMap(({ result }) => retainedQueryValue(result)?.units ?? [])
    .map(({ id, name, projectId }): KnownPlace => ({
      place: `unit:${id}`,
      kind: "Server",
      id,
      name,
      project: projectId,
      org: projects.find((project) => project.id === projectId)?.org ?? null,
    }));
  return {
    node: (retainedQueryValue(reads.me)?.node.length ?? 0) > 0,
    organisationsAnswered: !AsyncResult.isInitial(reads.orgs),
    known: [...orgs, ...projects, ...units],
  };
};

export const placeById = ({ known }: Places, id: string) =>
  known.find((place) => place.id === id) ?? null;

export const placeName = (places: Places, place: string): string | null =>
  place === "node"
    ? "Node"
    : (placeById(places, place.slice(place.indexOf(":") + 1))?.name ?? null);

const isInside = ({ place, project, org }: KnownPlace, within: Runtime.Place | null) =>
  within === null ||
  (within !== place && (within === `project:${project}` || within === `org:${org}`));

export const placeChoices = ({ node, known }: Places, within: Runtime.Place | null) => {
  const choices = known
    .filter((place) => isInside(place, within))
    .map(({ place, kind, name }) => ({ value: place, label: `${kind}: ${name}` }));
  return within === null && node
    ? [...choices, { value: "node" as const, label: "Node" }]
    : choices;
};
