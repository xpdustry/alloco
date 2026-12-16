import {
  infiniteQueryOptions,
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";

import { toast } from "../ui/Toaster.tsx";
import { api, read, readQuery, send, useAction, type Schemas } from "./client.ts";
import { roots } from "./keys.ts";
import { withheld } from "./problem.ts";

type Build = Schemas["Build"];
type BuildLog = Schemas["BuildLog"];

/** Keyed under roots.builds so SSE build events invalidate these queries. */
export const buildsKey = (project: string) => [...roots.builds, project];
const buildKey = (build: string) => [...roots.builds, "one", build];
const buildLogKey = (build: string) => ["buildLog", build];

const POLL_MS = 2_000;
const LOG_POLL_MS = 1_000;

export const isActive = (state: Schemas["BuildState"]) =>
  state === "running" || state === "needs_attention";

export const isDeployable = (build: Pick<Build, "state" | "imageAvailable">) =>
  build.state === "succeeded" && build.imageAvailable;

const anyActive = (builds: ReadonlyArray<Build> | undefined) =>
  builds?.some((build) => isActive(build.state)) === true;

/** The newest page of `project`'s builds: where a running build always is. */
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
    refetchInterval: (query) => (anyActive(query.state.data?.builds) ? POLL_MS : false),
  });

/**
 * `project`'s builds, older pages as asked. A refetch reads as many pages as are loaded, each
 * from where the one before ended, so new builds push rows down without dropping or repeating any.
 * It never polls: `useActiveBuilds` watches the builds still going.
 */
export const buildPagesQuery = (project: string) =>
  infiniteQueryOptions({
    queryKey: [...buildsKey(project), "pages"],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/projects/{projectId}/builds", {
          params: {
            path: { projectId: project },
            query: { limit: "25", ...(pageParam === "" ? {} : { before: pageParam }) },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });

/**
 * The builds of `project` a server can run, newest first, older pages as asked. Five are kept
 * beside those a server runs, and every build of an image a server runs stays: no bound but time.
 */
export const deployableBuildsQuery = (project: string) =>
  infiniteQueryOptions({
    queryKey: [...buildsKey(project), "deployable"],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/projects/{projectId}/builds", {
          params: {
            path: { projectId: project },
            query: {
              deployable: "true",
              limit: "50",
              ...(pageParam === "" ? {} : { before: pageParam }),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });

/** Every build the loaded pages hold, newest first. */
export const buildsOf = (
  data: { readonly pages: ReadonlyArray<Schemas["BuildList"]> } | undefined,
) => data?.pages.flatMap((page) => page.builds) ?? [];

export const buildQuery = (build: string) =>
  readQuery(buildKey(build), (signal) =>
    api.GET("/v1/builds/{buildId}", { params: { path: { buildId: build } }, signal }),
  );

// A build ends with its state: `finishedAt` never moves alone.
const moved = (shown: Build, now: Build | undefined) =>
  now !== undefined && (now.state !== shown.state || now.commit !== shown.commit);

/**
 * Polls each build `builds` shows still going, alone, and refreshes `project`'s lists while one
 * reads otherwise: rereading every loaded page each tick would cost a request per page. A refresh
 * that fails, or brings an answer already old, is tried again after the next poll, at most once a
 * poll, joining one still under way rather than cancel it.
 */
export const useActiveBuilds = (project: string, builds: ReadonlyArray<Build>) => {
  const client = useQueryClient();
  const active = builds.filter((build) => isActive(build.state));
  const polled = useQueries({
    queries: active.map((build) => ({ ...buildQuery(build.id), refetchInterval: POLL_MS })),
  });
  const stale = active.some((build, index) => moved(build, polled[index]?.data?.build));
  const polledAt = Math.max(0, ...polled.map((each) => each.dataUpdatedAt));
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- a build read alone has moved on: the lists showing it refetch, once per poll until they agree.
  useEffect(() => {
    if (stale && polledAt > 0)
      void client.invalidateQueries({ queryKey: buildsKey(project) }, { cancelRefetch: false });
  }, [stale, polledAt, client, project]);
};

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

/** A log polls until its build ends, or until the node withholds it: that build is not coming back. */
export const logPollMs = (log: LogSoFar | undefined, error: unknown = null): number | false => {
  if (log?.done === true || withheld(error)) return false;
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
    refetchInterval: (query) => logPollMs(query.state.data, query.state.error),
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
      invalidates: (build) => [buildsKey(project), buildKey(build), buildLogKey(build)],
    },
  );
