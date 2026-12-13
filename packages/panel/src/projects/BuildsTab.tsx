import { useQuery, useQueryClient } from "@tanstack/react-query";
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

import { buildsQuery } from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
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
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { STATUS_HIGHLIGHT } from "../ui/StatusDot.tsx";
import { Time } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { BuildDuration } from "./BuildDuration.tsx";
import { BuildLogSheet } from "./BuildLogSheet.tsx";
import {
  BUILD_STATES,
  buildLabel,
  dockerfileLabel,
  failureReason,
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
  const attention = build.state === "needs_attention";
  const issue = (build.state === "failed" || attention) && build.error;
  const tone = attention
    ? "text-warning-foreground"
    : build.state === "failed"
      ? "text-destructive-foreground"
      : undefined;
  const pruned = build.state === "succeeded" && !build.imageAvailable;
  return (
    <li
      className={cn(
        "group relative grid grid-cols-build items-center gap-x-2 px-3 py-2 text-xs text-muted-foreground transition-colors @md:gap-x-3 @md:px-4 @2xl:grid-cols-build-medium @4xl:grid-cols-build-wide",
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
      <div className="min-w-0 truncate text-sm font-medium text-foreground @max-4xl:col-start-2 @max-4xl:row-start-1">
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
            <span className="shrink-0 @sm:hidden">{shortCommit(build.commit)}</span>
            <span className="relative z-10 hidden shrink-0 @sm:inline-flex">
              <CopyableValue
                className="pointer-coarse:min-h-9"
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
        ) : build.imageBytes !== null ? (
          <>
            <Package aria-hidden className="size-3.5" />
            <DataSize bytes={build.imageBytes} className="cursor-pointer no-underline" />
          </>
        ) : (
          state.label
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
      {issue ? (
        <span
          className={cn(
            "col-span-2 col-start-2 truncate pt-0.5 @2xl:col-span-4 @2xl:col-start-2 @4xl:col-span-5 @4xl:col-start-2",
            tone,
          )}
        >
          {failureReason(issue)}
        </span>
      ) : pruned || build.state !== "succeeded" ? (
        <span className={cn("col-span-2 col-start-2 @2xl:hidden", tone)}>
          {pruned ? "Image pruned" : state.label}
        </span>
      ) : null}
    </li>
  );
}

function BuildHistory({
  builds,
  onLog,
  clear,
}: {
  readonly builds: ReadonlyArray<Build>;
  readonly onLog: (id: string) => void;
  readonly clear: () => void;
}) {
  if (!builds.length)
    return (
      <EmptyState
        icon="search"
        title="No matching builds"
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

export function BuildsTab({ org, project }: { readonly org: string; readonly project: string }) {
  const client = useQueryClient();
  const builds = useQuery(buildsQuery(project));
  const create = useCapability({ action: "build.create", targets: { project } });
  const [creating, setCreating] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const read = remoteOf(builds, (data) => data.builds);
  const list = dataOf(read);
  const shown = list?.find((build) => build.id === viewing);
  const onLog = (id: string) => {
    setViewing(id);
    setOpen(true);
  };
  // A build can be accepted even if refreshing history fails. Keep the current log in that case.
  const started = (id: string) => {
    const current = client.getQueryData(buildsQuery(project).queryKey);
    if (current?.builds.some((build) => build.id === id)) onLog(id);
    else toast("info", "Couldn’t load the new build", "Refresh Builds to open its log.");
  };
  const results = list ? filteredBuilds(list, query) : [];
  const first = results[0];
  const filter =
    (list?.length ?? 0) > 5 || query !== "" ? (
      <QuickFilter
        label="Filter builds"
        className="h-8 min-w-0 flex-1 @md/builds:w-44 @md/builds:flex-none @xl/builds:w-56 pointer-coarse:h-10 pointer-coarse:[&_button]:size-10"
        {...(query.trim() && first ? { onOpenFirst: () => onLog(first.id) } : {})}
        value={query}
        onChange={setQuery}
      />
    ) : null;
  return (
    <Card className="@container/builds">
      <CardHeader
        className={
          filter
            ? "@max-md/builds:flex @max-md/builds:[&>[data-slot=card-action]]:block @max-md/builds:[&>[data-slot=card-action]]:w-full @max-md/builds:[&>[data-slot=card-title]]:sr-only"
            : undefined
        }
        title="Builds"
        count={query.trim() && list ? `${results.length} of ${list.length}` : list?.length}
        actions={
          <div className="flex min-w-0 items-center gap-2">
            {filter}
            <GatedButton
              gate={create}
              size="sm"
              className="pointer-coarse:h-10"
              onClick={() => setCreating(true)}
            >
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
        {() => <BuildHistory builds={results} onLog={onLog} clear={() => setQuery("")} />}
      </Remote>
      {shown === undefined ? null : (
        <BuildLogSheet
          org={org}
          build={shown}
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
