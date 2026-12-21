/** Node › System and Logs: how alloco and its gateway stand, its updates, the `alloco.db` backups, its log. */
import {
  infiniteQueryOptions,
  keepPreviousData,
  type QueryClient,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { api, read, readQuery, type Schemas, send, useAction } from "./client.ts";
import { keys, roots } from "./keys.ts";
import type { Based } from "./seen.ts";

export const systemStatusQuery = queryOptions({
  queryKey: keys.systemStatus,
  queryFn: ({ signal }) => read(api.GET("/v1/system/status", { signal })),
  refetchInterval: 30_000,
});

export const systemBackupsQuery = queryOptions({
  queryKey: keys.systemBackups,
  queryFn: ({ signal }) => read(api.GET("/v1/system/backups", { signal })),
  refetchInterval: 30_000,
});

export const useCreateSystemBackup = () =>
  useAction(() => read(api.POST("/v1/system/backups")), {
    success: "Backup created",
    invalidates: () => [roots.system],
  });

export const useDeleteSystemBackup = () =>
  useAction(
    (backup: string) =>
      send(
        api.DELETE("/v1/system/backups/{backupId}", {
          params: { path: { backupId: backup } },
        }),
      ),
    { inline: true, success: "Backup deleted", invalidates: () => [roots.system] },
  );

type UpdateStatus = Schemas["SystemUpdateStatus"];

/** The checked release, when it is newer than this node and this node can install it. */
export const offeredRelease = (status: UpdateStatus) =>
  status.supported &&
  !status.inProgress &&
  !status.needsRecovery &&
  status.available !== null &&
  !status.available.upToDate
    ? status.available
    : null;

/** The release this node could install, as its own last check found it. Reading this starts neither. */
export const useOfferedRelease = (enabled: boolean) => {
  const status = useQuery({
    ...systemUpdateQuery,
    staleTime: 60_000,
    refetchInterval: 300_000,
    enabled,
  });
  return !enabled || !status.data || status.isError ? null : offeredRelease(status.data);
};

/** Polled every 2 seconds while an update is under way, so a reloaded page follows it too. */
export const systemUpdateQuery = queryOptions({
  queryKey: keys.systemUpdate,
  queryFn: ({ signal }) => read(api.GET("/v1/system/update", { signal })),
  refetchInterval: (query) => (query.state.data?.inProgress === true ? 2000 : 30_000),
});

export const useCheckSystemUpdate = () => {
  const client = useQueryClient();
  return useAction(() => read(api.POST("/v1/system/update/check")), {
    inline: true,
    after: (status) => {
      client.setQueryData(keys.systemUpdate, status);
    },
  });
};

/** An update or restart this page started: what it went to, from what, and when (epoch milliseconds). */
export interface StartedUpdate {
  readonly updateId: string;
  /** A restart keeps the release: only its record says how it went. */
  readonly kind?: "restart";
  readonly targetVersion: string;
  readonly fromVersion: string;
  readonly at: number;
}

export const useStartSystemUpdate = () => {
  const client = useQueryClient();
  return useAction(
    (allocoImage: string) => read(api.POST("/v1/system/update", { body: { allocoImage } })),
    {
      inline: true,
      // Start following immediately. The node may already be replacing itself.
      after: () => {
        void client.invalidateQueries({ queryKey: keys.systemUpdate });
      },
    },
  );
};

/** One look at the node mid-update: who answers `/v1/readyz`, and what it says of the update. */
export interface UpdateProbe {
  /** The version answering, `null` while nothing does (the node is restarting). */
  readonly answering: string | null;
  /** `null` while the update status cannot be read. */
  readonly status: UpdateStatus | null;
  readonly at: number;
}

export type UpdateProgress =
  | { readonly kind: "working"; readonly label: string }
  | { readonly kind: "done"; readonly version: string }
  | { readonly kind: "rolled_back"; readonly failure: string | null }
  | { readonly kind: "interrupted" }
  | { readonly kind: "stalled" }
  | { readonly kind: "timed_out" };

/** How long the panel follows an update before saying it lost track: the updater's own budget. */
export const UPDATE_WAIT_MS = 3 * 60_000;
/** The updater writes its first record within seconds; none by then means it stopped early. */
const STALL_MS = 15_000;

const STAGE_LABELS: Readonly<Record<Schemas["SystemUpdateStage"], string>> = {
  running: "Swapping in the new release",
  rolling_back: "The new release failed; rolling back",
  awaiting_previous: "Bringing the previous release back",
  done: "Updated",
  rolled_back: "Rolled back",
};

const RESTART_LABELS: Readonly<Record<Schemas["SystemUpdateStage"], string>> = {
  running: "Restarting alloco and checking it stays ready",
  rolling_back: "The restarted node failed; rolling back",
  awaiting_previous: "Bringing alloco back as it ran before",
  done: "Restarted",
  rolled_back: "Rolled back",
};

/** Where an update this page started stands, from one probe: settled only by its own record. */
export const progressOf = (started: StartedUpdate, probe: UpdateProbe): UpdateProgress => {
  const labels = started.kind === "restart" ? RESTART_LABELS : STAGE_LABELS;
  const record = probe.status?.record;
  const ours = record?.updateId === started.updateId ? record : null;
  if (ours?.stage === "done") return { kind: "done", version: ours.targetVersion };
  if (ours?.stage === "rolled_back") return { kind: "rolled_back", failure: ours.failure };
  const waited = probe.at - started.at;
  if (waited > UPDATE_WAIT_MS) return { kind: "timed_out" };
  if (probe.answering === null) return { kind: "working", label: "Restarting alloco" };
  if (ours !== null && probe.status?.needsRecovery === true) return { kind: "interrupted" };
  if (probe.answering === started.targetVersion && probe.answering !== started.fromVersion) {
    return { kind: "working", label: `alloco ${probe.answering} is up; checking it stays ready` };
  }
  if (ours !== null) return { kind: "working", label: labels[ours.stage] };
  if (
    probe.status !== null &&
    !probe.status.inProgress &&
    !probe.status.needsRecovery &&
    waited > STALL_MS
  ) {
    return { kind: "stalled" };
  }
  return { kind: "working", label: "Starting the updater" };
};

const isSettled = (progress: UpdateProgress | undefined) =>
  progress !== undefined && progress.kind !== "working";

/** `null` when the node does not answer; a `503` still says which version is up. */
const answering = async (signal: AbortSignal) => {
  const ready = await api.GET("/v1/readyz", { signal }).catch(() => null);
  const error = ready?.error;
  return ready?.data?.version ?? (error !== undefined && "version" in error ? error.version : null);
};

/** Follows `started` every 2 seconds until it settles, then refreshes Node › System once. */
export const useUpdateProgress = (started: StartedUpdate | null) => {
  const client = useQueryClient();
  return useQuery({
    queryKey: keys.updateProgress(started?.updateId ?? ""),
    enabled: started !== null,
    queryFn: async ({ signal }): Promise<UpdateProgress> => {
      if (started === null) return { kind: "working", label: "" };
      const version = await answering(signal);
      const status = await read(api.GET("/v1/system/update", { signal })).catch(() => null);
      const progress = progressOf(started, { answering: version, status, at: Date.now() });
      if (isSettled(progress)) await client.invalidateQueries({ queryKey: roots.system });
      return progress;
    },
    refetchInterval: (query) => (isSettled(query.state.data) ? false : 2000),
    retry: false,
  });
};

/** The severity buckets the server counts: `DEBUG` holds `TRACE` and `DEBUG`, `ERROR` `FATAL`. */
export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export const LOG_LEVELS: ReadonlyArray<LogLevel> = ["DEBUG", "INFO", "WARN", "ERROR"];

export interface LogFilter {
  /** In `LOG_LEVELS` order, never empty: all three show every line. */
  readonly levels: ReadonlyArray<LogLevel>;
  /** Empty matches everything. */
  readonly search: string;
}

const LOG_PAGE = "100";

/** Newest first, a page at a time (`""` asks for the newest, then each `nextCursor` reads on); a new filter keeps the lines already shown until its own arrive. */
export const systemLogsQuery = ({ levels, search }: LogFilter) =>
  infiniteQueryOptions({
    queryKey: keys.systemLogs(levels.join(","), search),
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/system/logs", {
          params: {
            query: {
              limit: LOG_PAGE,
              ...(levels.length === LOG_LEVELS.length ? {} : { levels: levels.join(",") }),
              ...(search === "" ? {} : { search }),
              ...(pageParam === "" ? {} : { before: pageParam }),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });

/** Reads the newest page again and drops the older ones, which a refresh would reread one by one. */
export const refreshSystemLogs = (client: QueryClient, filter: LogFilter) => {
  const { queryKey } = systemLogsQuery(filter);
  client.setQueryData(queryKey, (data) =>
    data === undefined
      ? data
      : { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
  );
  return client.refetchQueries({ queryKey, exact: true });
};

export const buildSettingsQuery = readQuery(keys.buildSettings, (signal) =>
  api.GET("/v1/system/builds", { signal }),
);

export const useUpdateBuildSettings = () =>
  useAction(
    (body: Based<Schemas["RevisedBuildSettings"]>) => send(api.PUT("/v1/system/builds", { body })),
    { inline: true, success: "Build settings saved", invalidates: () => [keys.buildSettings] },
  );

export const startSettingsQuery = readQuery(keys.startSettings, (signal) =>
  api.GET("/v1/system/starts", { signal }),
);

export const useUpdateStartSettings = () =>
  useAction(
    (body: Based<Schemas["RevisedStartSettings"]>) => send(api.PUT("/v1/system/starts", { body })),
    { inline: true, success: "Start settings saved", invalidates: () => [keys.startSettings] },
  );

export const dockerHubQuery = readQuery(keys.dockerHub, (signal) =>
  api.GET("/v1/system/registry/docker-hub", { signal }),
);

export const useUpdateDockerHub = (success: string) =>
  useAction(
    (body: Based<Schemas["DockerHubCredentialUpdate"]>) =>
      send(api.PUT("/v1/system/registry/docker-hub", { body })),
    { inline: true, success, invalidates: () => [keys.dockerHub] },
  );

export const nodeSettingsQuery = readQuery(keys.nodeSettings, (signal) =>
  api.GET("/v1/system/settings", { signal }),
);

export const useUpdateNodeSettings = () =>
  useAction(
    (body: Based<Schemas["NodeSettingsUpdate"]>) =>
      send(api.PATCH("/v1/system/settings", { body })),
    { inline: true, success: "Node settings saved", invalidates: () => [keys.nodeSettings] },
  );

export const useRestartSystem = () => {
  const client = useQueryClient();
  return useAction(() => read(api.POST("/v1/system/restart")), {
    inline: true,
    // Start following immediately. The node may already be going away.
    after: () => {
      void client.invalidateQueries({ queryKey: keys.systemUpdate });
    },
  });
};
