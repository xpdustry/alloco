import {
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Ban,
  CircleCheck,
  CircleX,
  GitBranch,
  LoaderCircle,
  Package,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";

import { buildPagesQuery, buildQuery, buildsOf, useActiveBuilds } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { withheld } from "../api/problem.ts";
import { dataOf, remoteOf } from "../api/remote.ts";
import { Button } from "../ui/Button.tsx";
import { Card, CardHeader } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { STATUS_HIGHLIGHT } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { BuildDuration } from "./BuildDuration.tsx";
import { BuildLogSheet } from "./BuildLogSheet.tsx";
import { BuildStateWord } from "./BuildState.tsx";
import {
  BUILD_STATES,
  buildLabel,
  dockerfileLabel,
  filteredBuilds,
  shortCommit,
  sourceName,
} from "./buildView.ts";
import { NewBuildDialog } from "./NewBuildDialog.tsx";

type Build = Schemas["Build"];

const MARKS = {
  running: [LoaderCircle, "bg-info/10 text-info-foreground motion-safe:[&>svg]:animate-spin"],
  needs_attention: [TriangleAlert, "bg-warning/10 text-warning-foreground", STATUS_HIGHLIGHT.warn],
  failed: [CircleX, "bg-destructive/10 text-destructive", STATUS_HIGHLIGHT.danger],
  cancelled: [Ban, "bg-muted text-muted-foreground"],
  succeeded: [CircleCheck, "bg-success/10 text-success-foreground"],
} as const;

function BuildRow({ build, onLog }: { readonly build: Build; readonly onLog: () => void }) {
  const state = BUILD_STATES[build.state];
  const [Glyph, color, highlight] = MARKS[build.state];
  const path = dockerfileLabel(build);
  const tone =
    build.state === "needs_attention"
      ? "text-warning-foreground"
      : build.state === "failed"
        ? "text-destructive-foreground"
        : undefined;
  const pruned = build.state === "succeeded" && !build.imageAvailable;
  return (
    <li
      className={cn(
        // 10 px below the commit, so its 44 px copy target stays inside the card that clips the list.
        "group relative grid grid-cols-build items-center gap-x-2 px-3 py-2 text-xs text-muted-foreground transition-colors @md:gap-x-3 @md:px-4 @2xl:grid-cols-build-medium @4xl:grid-cols-build-wide pointer-coarse:py-2.5 phone:px-4 phone:py-2.5",
        highlight ?? "hover:bg-accent/40 has-focus-visible:bg-accent/40",
      )}
    >
      <button
        type="button"
        className="row-start-1 w-fit cursor-pointer outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset @max-4xl:row-span-2"
        aria-label={`View log for ${buildLabel(build)}, ${state.label}`}
        onClick={onLog}
      >
        <Tooltip content={state.label} className="relative z-10 flex">
          <span className={cn("grid size-7 place-items-center rounded-lg", color)}>
            <Glyph className="size-4" aria-hidden />
          </span>
        </Tooltip>
      </button>
      <div className="min-w-0 truncate text-sm font-medium text-foreground @max-4xl:col-start-2 @max-4xl:row-start-1 phone:font-semibold">
        {sourceName(build.repository)}
        {path !== "Dockerfile" ? (
          <span className="ml-2 hidden font-mono text-xs font-normal text-muted-foreground @2xl:inline">
            {path}
          </span>
        ) : null}
      </div>
      <div className="flex min-h-6 min-w-0 items-center gap-2 font-mono @max-4xl:col-start-2 @max-4xl:row-start-2">
        <span className="inline-flex min-w-0 items-center gap-1">
          <GitBranch className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{build.ref}</span>
        </span>
        {build.commit !== null ? (
          <>
            <span className="shrink-0 desk:@sm:hidden">{shortCommit(build.commit)}</span>
            <span className="relative z-10 hidden shrink-0 desk:@sm:inline-flex">
              <CopyableValue
                truncate
                text={build.commit}
                what="Commit"
                shown={shortCommit(build.commit)}
              />
            </span>
          </>
        ) : null}
      </div>
      <div
        className={cn("flex items-center gap-1.5 @max-2xl:hidden @2xl:@max-4xl:row-span-2", tone)}
      >
        {pruned ? (
          "Image pruned"
        ) : build.state !== "running" && build.imageBytes !== null ? (
          <>
            <Package aria-hidden className="size-3.5" />
            <DataSize bytes={build.imageBytes} className="cursor-pointer no-underline" />
          </>
        ) : (
          <BuildStateWord build={build} />
        )}
      </div>
      <span className="text-right @max-2xl:col-start-3 @max-2xl:row-start-2 @2xl:@max-4xl:row-span-2">
        <BuildDuration build={build} />
      </span>
      <span className="w-fit justify-self-end @max-2xl:col-start-3 @max-2xl:row-start-1 @2xl:@max-4xl:row-span-2">
        <span className="sr-only">Started </span>
        <Time at={build.createdAt} className="cursor-pointer no-underline" />
      </span>
      <Icon
        name="chevronRight"
        className="size-4 group-hover:text-foreground @max-4xl:row-span-2"
      />
      {pruned || build.state === "running" || build.state === "cancelled" ? (
        <span className="col-span-2 col-start-2 @2xl:hidden">
          {pruned ? "Image pruned" : <BuildStateWord build={build} />}
        </span>
      ) : null}
    </li>
  );
}

/** How many builds are loaded, with `+` while older ones remain. */
const countOf = (list: ReadonlyArray<Build>, more: boolean) =>
  more ? `${list.length}+` : list.length;

function BuildHistory({
  builds,
  loaded,
  onLog,
  clear,
}: {
  readonly builds: ReadonlyArray<Build>;
  /** How many builds the search covered, while older ones are left to load. */
  readonly loaded: number | null;
  readonly onLog: (id: string) => void;
  readonly clear: () => void;
}) {
  if (!builds.length)
    return (
      <EmptyState
        icon="search"
        title={loaded === null ? "No matching builds" : `No match in the ${loaded} builds loaded`}
        {...(loaded === null ? {} : { children: "Load more to search older ones." })}
        action={
          <Button size="sm" onClick={clear}>
            Clear filter
          </Button>
        }
      />
    );
  return (
    <ul className="divide-y" aria-label="Build history">
      {builds.map((build) => (
        <BuildRow key={build.id} build={build} onLog={() => onLog(build.id)} />
      ))}
    </ul>
  );
}

/** Seeds `id`'s own read from its row, so its log outlasts the row leaving the loaded pages. */
const seed = (client: QueryClient, project: string, id: string) => {
  // Read now, not as rendered: a build just started is in the cache before it is on screen.
  const data = client.getQueryData(buildPagesQuery(project).queryKey);
  const row = buildsOf(data).find((build) => build.id === id);
  const cursor = data?.pages[0]?.cursor;
  if (row !== undefined && cursor !== undefined)
    client.setQueryData(buildQuery(id).queryKey, { cursor, build: row });
};

/**
 * The log follows its build, not its row: one a refresh moved past the loaded pages is read alone.
 * `gone` once the node withholds it: the build was removed, or is no longer the caller's.
 */
const useViewed = (viewing: string | null, list: ReadonlyArray<Build> | undefined) => {
  const listed = list?.find((build) => build.id === viewing);
  const alone = useQuery({
    ...buildQuery(viewing ?? ""),
    enabled: viewing !== null && listed === undefined,
    // Asked again as its row leaves, however fresh: only the node can say whether it is still there.
    staleTime: 0,
  });
  const build = listed ?? (viewing === null ? undefined : alone.data?.build);
  return { build, gone: listed === undefined && alone.isError && withheld(alone.error) };
};

/** The quick filter, once there are enough builds to want one; it searches loaded builds only. */
const filterOf = (
  list: ReadonlyArray<Build> | undefined,
  more: boolean,
  query: string,
  setQuery: (query: string) => void,
  first: Build | undefined,
  onLog: (id: string) => void,
) => {
  if ((list?.length ?? 0) <= 5 && query === "") return null;
  const placeholder = more
    ? "Filter loaded builds"
    : list
      ? `Filter ${list.length} builds`
      : "Filter builds";
  return (
    <QuickFilter
      label="Filter builds"
      placeholder={placeholder}
      className="flex-1 @md/builds:w-44 @md/builds:flex-none @xl/builds:w-56"
      {...(query.trim() && first ? { onOpenFirst: () => onLog(first.id) } : {})}
      value={query}
      onChange={setQuery}
    />
  );
};

export function BuildsTab({ org, project }: { readonly org: string; readonly project: string }) {
  const client = useQueryClient();
  const builds = useInfiniteQuery(buildPagesQuery(project));
  const create = useCapability({ action: "build.create", targets: { project } });
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const read = remoteOf(builds, buildsOf);
  const list = dataOf(read);
  useActiveBuilds(project, list ?? []);
  const { build: shown, gone } = useViewed(viewing, list);
  const onLog = (id: string) => {
    seed(client, project, id);
    setViewing(id);
    setOpen(true);
  };
  // A build can be accepted even if refreshing history fails. Keep the current log in that case.
  const started = (id: string) => {
    const current = client.getQueryData(buildPagesQuery(project).queryKey);
    if (buildsOf(current).some((build) => build.id === id)) onLog(id);
    else toast("info", "Couldn’t load the new build", "Refresh Builds to open its log.");
  };
  const loaded = list && countOf(list, builds.hasNextPage);
  const results = list ? filteredBuilds(list, query) : [];
  const filter = filterOf(list, builds.hasNextPage, query, setQuery, results[0], onLog);
  return (
    <Card className="@container/builds">
      <CardHeader
        className={
          filter
            ? "@max-md/builds:flex @max-md/builds:[&>[data-slot=card-action]]:block @max-md/builds:[&>[data-slot=card-action]]:w-full @max-md/builds:[&>[data-slot=card-title]]:sr-only"
            : undefined
        }
        title="Builds"
        count={query.trim() && list ? `${results.length} of ${loaded}` : loaded}
        actions={
          <div className="flex min-w-0 items-center gap-2">
            {filter}
            <GatedButton gate={create} size="toolbar" onClick={() => setCreating(true)}>
              <Icon name="plus" />
              New build
            </GatedButton>
          </div>
        }
      />
      <Remote
        data={read}
        retrying={builds.isFetching}
        className="m-4"
        empty={
          <EmptyState icon="archive" title="No builds yet" className="py-10">
            Build an image from a Git repository, then use it to create a server.
          </EmptyState>
        }
      >
        {() => (
          <BuildHistory
            builds={results}
            loaded={builds.hasNextPage ? (list?.length ?? 0) : null}
            onLog={onLog}
            clear={() => setQuery("")}
          />
        )}
      </Remote>
      <LoadMore query={builds} keepRefresh />
      {shown === undefined ? null : (
        <BuildLogSheet
          org={org}
          build={shown}
          gone={gone}
          open={open}
          onOpenChange={setOpen}
          onStarted={started}
        />
      )}
      {creating ? (
        <NewBuildDialog
          org={org}
          project={project}
          onClose={() => setCreating(false)}
          onStarted={started}
        />
      ) : null}
    </Card>
  );
}
