import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";

import { toast } from "../ui/Toaster.tsx";
import { api, read, send, useAction, type Schemas } from "./client.ts";
import { roots } from "./keys.ts";

type Build = Schemas["Build"];
type BuildLog = Schemas["BuildLog"];

/** Keyed under roots.builds so SSE build events invalidate this query. */
const buildsKey = (project: string) => [...roots.builds, project];
const buildLogKey = (build: string) => ["buildLog", build];

const POLL_MS = 2_000;
const LOG_POLL_MS = 1_000;

export const isActive = (state: Schemas["BuildState"]) =>
  state === "running" || state === "needs_attention";

export const isDeployable = (build: Pick<Build, "state" | "imageAvailable">) =>
  build.state === "succeeded" && build.imageAvailable;

export const buildsQuery = (project: string) =>
  queryOptions({
    queryKey: buildsKey(project),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/projects/{projectId}/builds", {
          params: { path: { projectId: project } },
          signal,
        }),
      ),
    refetchInterval: (query) =>
      query.state.data?.builds.some((build) => isActive(build.state)) === true ? POLL_MS : false,
  });

export const LOG_PAGE = 1_000;
/** Maximum consecutive full pages fetched per poll before yielding to the next tick. */
const CATCH_UP_PAGES = 10;
const CATCH_UP_MS = 100;
/** Maximum log lines retained in memory; older lines drop as new ones arrive. */
export const LOG_KEPT = 5_000;

export interface LogSoFar {
  readonly lines: ReadonlyArray<Schemas["BuildLogEntry"]>;
  readonly trimmed: number;
  readonly next: number;
  readonly epoch: string;
  readonly done: boolean;
  readonly behind: boolean;
}

/** Appends a log page while capping memory at LOG_KEPT, or replaces the buffer on reset. */
export const mergeLog = (previous: LogSoFar | undefined, page: BuildLog): LogSoFar => {
  const fresh = previous === undefined || page.reset;
  const lines = fresh ? page.entries : [...previous.lines, ...page.entries];
  const dropped = Math.max(0, lines.length - LOG_KEPT);
  return {
    lines: dropped === 0 ? lines : lines.slice(dropped),
    trimmed: (fresh ? 0 : previous.trimmed) + dropped,
    next: page.next,
    epoch: page.epoch,
    done: page.done,
    behind: !page.done && page.entries.length >= LOG_PAGE,
  };
};

export const readLog = async (
  previous: LogSoFar | undefined,
  fetchPage: (after: LogSoFar | undefined) => Promise<BuildLog>,
  pages = CATCH_UP_PAGES,
): Promise<LogSoFar> => {
  const log = mergeLog(previous, await fetchPage(previous));
  return log.behind && pages > 1 ? readLog(log, fetchPage, pages - 1) : log;
};

export const logPollMs = (log: LogSoFar | undefined): number | false => {
  if (log?.done === true) return false;
  return log?.behind === true ? CATCH_UP_MS : LOG_POLL_MS;
};

/** Streams incremental build log lines after the cached cursor until the build finishes. */
export const useBuildLog = (build: string) => {
  const client = useQueryClient();
  const queryKey = buildLogKey(build);
  return useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      readLog(client.getQueryData<LogSoFar>(queryKey), (after) =>
        read(
          api.GET("/v1/builds/{buildId}/log", {
            params: {
              path: { buildId: build },
              query: after === undefined ? {} : { after: String(after.next), epoch: after.epoch },
            },
            signal,
          }),
        ),
      ),
    refetchInterval: (query) => logPollMs(query.state.data),
  });
};

/**
 * Starts a build. Its refusal toasts unless `inline` (a form that shows it); `quiet` leaves the
 * success toast to the caller.
 */
export const useCreateBuild = (
  project: string,
  { inline = false, quiet = false }: { readonly inline?: boolean; readonly quiet?: boolean } = {},
) =>
  useAction(
    (body: Schemas["BuildCreate"]) =>
      send(
        api.POST("/v1/projects/{projectId}/builds", {
          params: { path: { projectId: project } },
          body,
        }),
      ),
    {
      inline,
      ...(quiet ? {} : { success: "Build started" }),
      invalidates: () => [buildsKey(project)],
    },
  );

export const useCancelBuild = (project: string) =>
  useAction(
    (build: string) =>
      read(api.POST("/v1/builds/{buildId}/cancel", { params: { path: { buildId: build } } })),
    {
      after: (result) =>
        toast("info", isActive(result.state) ? "Cancellation requested" : "Build already finished"),
      invalidates: (build) => [buildsKey(project), buildLogKey(build)],
    },
  );
