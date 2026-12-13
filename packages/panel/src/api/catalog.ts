import {
  infiniteQueryOptions,
  queryOptions,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

import { showing } from "../navigation/router.ts";
import { toast } from "../ui/Toaster.tsx";
import { useCapability } from "./capabilities.ts";
import { api, dropListed, read, send, useAction, type Schemas } from "./client.ts";
import { readsGone } from "./gone.ts";
import { keys, roots } from "./keys.ts";
import type { Based, SeenRevision } from "./seen.ts";

export const linkQuery = (kind: Schemas["LinkKind"], code: string) =>
  queryOptions({
    queryKey: keys.link(kind, code),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/links/{kind}/{code}", { params: { path: { kind, code } }, signal })),
  });

export const orgsQuery = queryOptions({
  queryKey: keys.orgs,
  queryFn: ({ signal }) => read(api.GET("/v1/orgs", { signal })),
});

export const orgQuery = (org: string) =>
  queryOptions({
    queryKey: keys.org(org),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/orgs/{orgId}", { params: { path: { orgId: org } }, signal })),
  });

export const orgUsageQuery = (org: string) =>
  queryOptions({
    queryKey: keys.orgUsage(org),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/orgs/{orgId}/usage", { params: { path: { orgId: org } }, signal })),
  });

/**
 * Reads `org`'s usage only for someone with Configuration read on all of it: a friend invited to
 * one project or server creates and edits servers without it.
 */
export const useOrgUsageIfReadable = (org: string) => {
  const gate = useCapability({ action: "config.read", targets: { scope: `org:${org}` } });
  const query = useQuery({ ...orgUsageQuery(org), retry: false, enabled: gate.allowed });
  return { usage: query.data?.usage, unread: gate.state === "denied" || query.isError };
};

export const projectsQuery = (org: string) =>
  queryOptions({
    queryKey: keys.projects(org),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/orgs/{orgId}/projects", { params: { path: { orgId: org } }, signal })),
  });

/** The organisation holding a project or server scope, read outside the cache, which signing in resets. */
export const orgOfScope = async (scope: string): Promise<string | null> => {
  const at = scope.indexOf(":");
  const kind = scope.slice(0, at);
  const id = scope.slice(at + 1);
  if (kind !== "unit" && kind !== "project") return null;
  const project =
    kind === "project"
      ? id
      : (await read(api.GET("/v1/units/{unitId}", { params: { path: { unitId: id } } }))).unit
          .projectId;
  const found = await read(
    api.GET("/v1/projects/{projectId}", { params: { path: { projectId: project } } }),
  );
  return found.project.organisationId;
};

export const projectQuery = (project: string) =>
  queryOptions({
    queryKey: keys.project(project),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/projects/{projectId}", { params: { path: { projectId: project } }, signal }),
      ),
  });

/** What a list last said, unless an event or a failed refresh since has put it in doubt. */
const trusted = <T>(client: QueryClient, queryKey: QueryKey) => {
  const state = client.getQueryState<T>(queryKey);
  return state === undefined || state.isInvalidated || state.status !== "success"
    ? undefined
    : state.data;
};

/** Shows the project as the organisation's list last had it until its own read answers. */
export const useProject = (org: string, project: string) => {
  const client = useQueryClient();
  return useQuery({
    ...projectQuery(project),
    placeholderData: () => {
      if (readsGone(client, keys.project(project))) return undefined;
      const list = trusted<Schemas["ProjectList"]>(client, keys.projects(org));
      const found = list?.projects.find((each) => each.id === project);
      return list && found && { cursor: list.cursor, project: found };
    },
  });
};

export const useCreateProject = (org: string) =>
  useAction(
    (name: string) =>
      send(
        api.POST("/v1/orgs/{orgId}/projects", {
          params: { path: { orgId: org } },
          body: { name },
        }),
      ),
    { inline: true, invalidates: () => [keys.projects(org)] },
  );

export const useRenameProject = () =>
  useAction(
    ({
      project,
      name,
      revision,
    }: {
      readonly project: string;
      readonly name: string;
      readonly revision: SeenRevision;
    }) =>
      send(
        api.PATCH("/v1/projects/{projectId}", {
          params: { path: { projectId: project } },
          body: { name, revision },
        }),
      ),
    { inline: true, success: "Project renamed", invalidates: () => [roots.projects] },
  );

export const unitsQuery = (project: string) =>
  queryOptions({
    queryKey: keys.units(project),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/projects/{projectId}/units", {
          params: { path: { projectId: project } },
          signal,
        }),
      ),
  });

export const unitQuery = (unit: string) =>
  queryOptions({
    queryKey: keys.unit(unit),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/units/{unitId}", { params: { path: { unitId: unit } }, signal })),
  });

/** Shows the server as its project's list last had it until its own read answers. */
export const useUnit = (unit: string) => {
  const client = useQueryClient();
  return useQuery({
    ...unitQuery(unit),
    placeholderData: () => {
      if (readsGone(client, keys.unit(unit))) return undefined;
      for (const { queryKey } of client.getQueryCache().findAll({ queryKey: roots.unitLists })) {
        const list = trusted<Schemas["UnitList"]>(client, queryKey);
        const found = list?.units.find((each) => each.id === unit);
        if (list && found) return { cursor: list.cursor, unit: found };
      }
      return undefined;
    },
  });
};

export const useCreateUnit = (project: string) =>
  useAction(
    (body: Schemas["UnitCreate"]) =>
      send(
        api.POST("/v1/projects/{projectId}/units", {
          params: { path: { projectId: project } },
          body,
        }),
      ),
    {
      inline: true,
      invalidates: () => [keys.units(project), keys.volumes(project), roots.operations],
    },
  );

/**
 * Patches a server against the seen revision (409 stale_revision on conflict). Running containers
 * apply changes on next restart.
 */
export const useUpdateUnit = (unit: Pick<Schemas["Unit"], "id" | "projectId">) =>
  useAction(
    (body: Based<Schemas["UnitUpdate"]>) =>
      send(api.PATCH("/v1/units/{unitId}", { params: { path: { unitId: unit.id } }, body })),
    {
      inline: true,
      invalidates: () => [
        keys.unit(unit.id),
        roots.unitLists,
        keys.volumes(unit.projectId),
        roots.orgUsage,
        roots.operations,
      ],
    },
  );

/**
 * Deletes a server and suppresses further reads immediately. Invokes leave after deletion if the
 * user is still on its page.
 */
export const useDeleteUnit = (unit: string, leave: () => void) =>
  useAction(() => send(api.DELETE("/v1/units/{unitId}", { params: { path: { unitId: unit } } })), {
    inline: true,
    deletes: () => unit,
    invalidates: () => [roots.unitLists, roots.operations],
    leave: (_answer, _, client) => {
      dropListed(client, roots.unitLists, "units", unit);
      if (showing(unit)) leave();
    },
  });

export type RecipeVerb = "install" | "update" | "reinstall";

const RECIPE_PATHS = {
  install: "/v1/units/{unitId}/actions/install",
  update: "/v1/units/{unitId}/actions/update",
  reinstall: "/v1/units/{unitId}/actions/reinstall",
} as const satisfies Readonly<Record<RecipeVerb, string>>;

export const useRecipeRun = (unit: string, verb: RecipeVerb) =>
  useAction(() => send(api.POST(RECIPE_PATHS[verb], { params: { path: { unitId: unit } } })), {
    inline: true,
    invalidates: () => [keys.unit(unit), roots.unitLists, roots.operations],
  });

/**
 * Asks the registry for the server's image tag again; the answer says whether the digest moved.
 * The caller shows a refusal inline, such as a private image no registry integration can pull.
 */
export const useRedeploy = (unit: string) =>
  useAction(
    (force: boolean) =>
      send(
        api.POST("/v1/units/{unitId}/actions/redeploy", {
          params: { path: { unitId: unit } },
          body: force ? { force } : {},
        }),
      ),
    {
      inline: true,
      invalidates: () => [keys.unit(unit), roots.unitLists, roots.operations],
      after: (result) => {
        if (result !== undefined && result.operationId !== null)
          toast("success", "Redeploy started");
      },
    },
  );

export const useRenameUnit = () =>
  useAction(
    ({
      unit,
      name,
      revision,
    }: {
      readonly unit: string;
      readonly name: string;
      readonly revision: SeenRevision;
    }) =>
      send(
        api.PATCH("/v1/units/{unitId}", {
          params: { path: { unitId: unit } },
          body: { name, revision },
        }),
      ),
    { inline: true, success: "Server renamed", invalidates: () => [roots.units] },
  );

export type PowerVerb = "start" | "stop" | "restart" | "cancel-wait";

const POWER_DONE: Readonly<Record<PowerVerb, string>> = {
  start: "Start requested",
  stop: "Stop requested",
  restart: "Restart requested",
  "cancel-wait": "Dependency wait cancelled",
};

const POWER_PATHS = {
  start: "/v1/units/{unitId}/actions/start",
  stop: "/v1/units/{unitId}/actions/stop",
  restart: "/v1/units/{unitId}/actions/restart",
  "cancel-wait": "/v1/units/{unitId}/actions/cancel-wait",
} as const satisfies Readonly<Record<PowerVerb, string>>;

const power = (unit: string, verb: PowerVerb) =>
  send(api.POST(POWER_PATHS[verb], { params: { path: { unitId: unit } } }));

export const stopUnit = (unit: string) => power(unit, "stop");

/**
 * Suppresses mutation-cache toasts when the caller renders the outcome inline. A refused start
 * says why in `detail`, such as which host ports a process outside alloco holds.
 */
export const usePower = (unit: string, verb: PowerVerb, { inline = false } = {}) =>
  useAction(() => power(unit, verb), {
    ...(inline ? { inline } : { success: POWER_DONE[verb], detail: true }),
    invalidates: () => [keys.unit(unit), roots.unitLists],
  });

type MetricsSnapshot = Schemas["UnitMetricsSnapshot"];

/** Merges refreshed snapshots with newer live samples received from SSE. */
const withLaterSamples = (
  fresh: MetricsSnapshot,
  old: MetricsSnapshot | undefined,
): MetricsSnapshot => {
  const since = Date.parse(fresh.metrics.samples.at(-1)?.sampledAt ?? "");
  const later = (old?.metrics.samples ?? []).filter(
    (sample) => Number.isNaN(since) || Date.parse(sample.sampledAt) > since,
  );
  return later.length === 0
    ? fresh
    : { ...fresh, metrics: { ...fresh.metrics, samples: [...fresh.metrics.samples, ...later] } };
};

/**
 * Refetches historical rollups periodically because SSE only appends live samples.
 */
export const metricsQuery = (unit: string) =>
  queryOptions({
    queryKey: keys.metrics(unit),
    queryFn: async ({ client, signal }) =>
      withLaterSamples(
        await read(
          api.GET("/v1/units/{unitId}/metrics", { params: { path: { unitId: unit } }, signal }),
        ),
        client.getQueryData<MetricsSnapshot>(keys.metrics(unit)),
      ),
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: 5 * 60_000,
  });

export const unitRunsQuery = (unit: string) =>
  infiniteQueryOptions({
    queryKey: keys.unitRuns(unit),
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/units/{unitId}/runs", {
          params: {
            path: { unitId: unit },
            query: pageParam === "" ? { limit: "10" } : { before: pageParam, limit: "10" },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });

export const portsQuery = (unit: string) =>
  queryOptions({
    queryKey: keys.ports(unit),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/units/{unitId}/ports", { params: { path: { unitId: unit } }, signal })),
  });

export const useAddPort = (unit: string) =>
  useAction(
    (port: Schemas["PortCreate"]) =>
      send(
        api.POST("/v1/units/{unitId}/ports", {
          params: { path: { unitId: unit } },
          body: port,
        }),
      ),
    { inline: true, success: "Port added", invalidates: () => [keys.ports(unit)] },
  );

export const useRemovePort = (unit: string) =>
  useAction(
    (portId: string) =>
      send(
        api.DELETE("/v1/units/{unitId}/ports/{portId}", {
          params: { path: { unitId: unit, portId } },
        }),
      ),
    { success: "Port removed", invalidates: () => [keys.ports(unit), keys.domains(unit)] },
  );

export const recipesQuery = queryOptions({
  queryKey: keys.recipes,
  queryFn: ({ signal }) => read(api.GET("/v1/recipes", { signal })),
});

/** The recipes `org`'s new servers may run. */
export const orgRecipesQuery = (org: string) =>
  queryOptions({
    queryKey: keys.orgRecipes(org),
    queryFn: ({ signal }) =>
      read(api.GET("/v1/recipes", { params: { query: { organisationId: org } }, signal })),
  });
