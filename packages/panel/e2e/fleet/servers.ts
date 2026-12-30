import type { Call } from "../session.ts";

interface Named {
  readonly id: string;
  readonly name: string;
}

export interface Recipe {
  readonly slug: string;
  readonly latestRevision: { readonly id: string; readonly yaml: string };
}

export interface Server {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  readonly observedState: string | null;
}

const mountsOf = (unit: string, { latestRevision }: Recipe) =>
  [
    ...latestRevision.yaml.matchAll(
      /^ {2}- \{ name: ([\w-]+), target: ([^,\s]+), sizeGiB: (\d+)/gmu,
    ),
  ].map(([, name, target, size]) => ({
    create: { name: `${unit}-${name}`, capBytes: Number(size) * 1024 ** 3 },
    target,
  }));

export const createServer = async (
  call: Call,
  recipes: ReadonlyArray<Recipe>,
  ask: {
    readonly projectId: string;
    readonly name: string;
    readonly slug: string;
    readonly start: boolean;
  },
) => {
  const recipe = recipes.find(({ slug }) => slug === ask.slug);
  if (recipe === undefined) throw new Error(`The node does not have the ${ask.slug} recipe`);
  const { unit, operationId } = await call<{ unit: Server; operationId: string | null }>(
    "POST",
    `/api/projects/${ask.projectId}/units`,
    {
      name: ask.name,
      kind: "game",
      recipeRevisionId: recipe.latestRevision.id,
      mounts: mountsOf(ask.name, recipe),
      start: ask.start,
      ...(ask.slug === "paper" ? { values: { ACCEPT_EULA: "true" } } : {}),
    },
  );
  return { unit, operationId };
};

export const serversOf = async (call: Call) => {
  const { organisations } = await call<{ organisations: ReadonlyArray<Named> }>("GET", "/api/orgs");
  const lists = await Promise.all(
    organisations.map(({ id }) =>
      call<{ projects: ReadonlyArray<Named> }>("GET", `/api/orgs/${id}/projects`),
    ),
  );
  const projects = lists.flatMap((list) => list.projects);
  const held = await Promise.all(
    projects.map(({ id }) =>
      call<{ units: ReadonlyArray<Server> }>("GET", `/api/projects/${id}/units`),
    ),
  );
  return { organisations, projects, units: held.flatMap(({ units }) => units) };
};
