import { Bytes } from "@alloco/contract/pure";
import { GitBranch } from "lucide-react";
import { Fragment, useState } from "react";

import {
  isActive,
  isDeployable,
  useBuildLog,
  useCancelBuild,
  type LogSoFar,
} from "../api/builds.ts";
import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { stripAnsi } from "../console/ansi.ts";
import { AnsiText } from "../console/ConsoleLine.tsx";
import { useLogSearch, useLogViewport } from "../console/LogFind.tsx";
import { LogTools } from "../console/LogTools.tsx";
import { LogArea, LogLine, useLogLook } from "../console/LogView.tsx";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths } from "../navigation/router.ts";
import { allOf } from "../org/gates.ts";
import { Badge } from "../ui/Badge.tsx";
import { cn } from "../ui/cn.ts";
import { ConfirmDialog } from "../ui/ConfirmDialog.tsx";
import { CopyableValue } from "../ui/CopyButton.tsx";
import { DataSize } from "../ui/DataSize.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { GatedButton } from "../ui/GatedButton.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LogSheet, LogSheetDescription, LogNotice } from "../ui/LogSheet.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
import { Time } from "../ui/Time.tsx";
import { SECRET_BADGE } from "../variables/SecretValue.tsx";
import { BuildDuration } from "./BuildDuration.tsx";
import { BuildStateWord } from "./BuildState.tsx";
import {
  BUILD_STATES,
  buildLabel,
  dockerfileLabel,
  failureReason,
  shortCommit,
  sourceName,
} from "./buildView.ts";
import { draftFromBuild } from "./newServerDraft.ts";
import { RebuildButton } from "./RebuildButton.tsx";

type Build = Schemas["Build"];

function Output({ log, live }: { readonly log: LogSoFar; readonly live: boolean }) {
  const look = useLogLook();
  const search = useLogSearch(log.lines);
  const [follow, setFollow] = useState(true);
  const { viewportRef, onScroll, searching } = useLogViewport(follow, setFollow, search);
  return (
    <>
      <LogTools
        look={look}
        search={search}
        lines={log.lines}
        stamps={false}
        live={live ? { follow, onFollow: setFollow } : undefined}
      >
        <span className="flex items-center gap-2 pl-1 text-xs font-medium">
          <Icon name="terminal" className="size-4 text-muted-foreground" />
          Build log
        </span>
      </LogTools>
      {log.trimmed > 0 || (log.lines[0]?.seq ?? 1) > 1 ? (
        <LogNotice>
          Showing the latest {log.lines.length.toLocaleString("en")}{" "}
          {log.lines.length === 1 ? "line" : "lines"}.
        </LogNotice>
      ) : null}
      <LogArea
        wrap={look.wrap}
        label="Build output"
        viewportRef={viewportRef}
        onScroll={onScroll}
        onLatest={!live || follow || searching ? null : () => setFollow(true)}
        className="flex-1 bg-background text-foreground"
      >
        {log.lines.length === 0 ? (
          <EmptyState
            icon="terminal"
            title={log.done ? "No build output" : "Starting build…"}
            className="font-sans"
          />
        ) : null}
        {log.lines.map((line) => (
          <LogLine key={line.seq} wrap={look.wrap} stamps={false}>
            <AnsiText
              text={line.text}
              matches={search.byLine.get(line.seq)}
              current={search.current?.seq === line.seq ? search.current.from : undefined}
            />
          </LogLine>
        ))}
      </LogArea>
    </>
  );
}

function BuildDetails({ build }: { readonly build: Build }) {
  const count = Object.keys(build.args).length;
  const path = dockerfileLabel(build);
  const summary = [
    build.state === "succeeded" && !build.imageAvailable
      ? "Image pruned"
      : build.imageBytes !== null
        ? Bytes.format(build.imageBytes)
        : null,
    path === "Dockerfile" ? null : path,
    count > 0 ? `${count} argument${count === 1 ? "" : "s"}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <Disclosure.Root className="text-xs">
      <Disclosure.Trigger className="group flex w-full items-center gap-1 rounded py-1 font-medium text-muted-foreground focus-ring hover:text-foreground max-md:min-h-11 any-pointer-coarse:min-h-11">
        <Icon
          name="chevronRight"
          className="size-3.5 group-data-[panel-open]:rotate-90 motion-safe:transition-transform"
        />
        <span className="shrink-0">Build details</span>
        <span className="ml-1 truncate font-normal">{summary}</span>
      </Disclosure.Trigger>
      <Disclosure.Panel>
        <dl className="mt-1 grid grid-cols-build-details items-baseline gap-x-3 gap-y-1">
          <dt className="text-muted-foreground">Repository</dt>
          <dd className="min-w-0">
            <CopyableValue text={build.repository} what="Repository" />
          </dd>
          <dt className="text-muted-foreground">Git ref</dt>
          <dd className="min-w-0">
            <CopyableValue text={build.ref} what="Git ref" />
          </dd>
          <dt className="text-muted-foreground">Dockerfile</dt>
          <dd className="min-w-0">
            <CopyableValue text={dockerfileLabel(build)} what="Dockerfile path" />
          </dd>
          {build.imageBytes !== null ? (
            <>
              <dt className="text-muted-foreground">Image</dt>
              <dd>
                <DataSize bytes={build.imageBytes} />
                {build.imageAvailable ? null : " (pruned)"}
              </dd>
            </>
          ) : null}
        </dl>
        {Object.keys(build.args).length > 0 ? (
          <dl aria-label="Build arguments" className="mt-2 flex flex-wrap gap-1.5">
            {Object.entries(build.args).map(([name, arg]) => (
              <div
                key={name}
                className="flex max-w-full flex-wrap items-center rounded-md border px-1.5 py-0.5 font-mono wrap-anywhere"
              >
                <dt>{name}</dt>
                {arg.secret ? (
                  <dd className="ml-1.5 font-sans">{SECRET_BADGE}</dd>
                ) : (
                  <dd className="text-muted-foreground">={arg.value}</dd>
                )}
              </div>
            ))}
          </dl>
        ) : null}
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

function ErrorDetail({ error, failed }: { readonly error: string; readonly failed: boolean }) {
  const summary = failureReason(error);
  const message = stripAnsi(error).trim();
  return (
    <div
      className={cn(
        "border-t px-4 text-xs wrap-anywhere",
        failed ? "bg-destructive/5 text-destructive-foreground" : "text-muted-foreground",
      )}
    >
      {message === summary ? (
        <p className="flex items-start gap-2 py-2">
          {failed ? <Icon name="alert" className="mt-0.5 size-3.5" /> : null}
          {summary}
        </p>
      ) : (
        <Disclosure.Root className="min-w-0">
          <Disclosure.Trigger className="group flex min-h-8 w-full items-center gap-2 rounded py-1.5 text-left focus-ring max-md:min-h-11 any-pointer-coarse:min-h-11">
            {failed ? <Icon name="alert" className="size-3.5" /> : null}
            <span className="line-clamp-2 flex-1">{summary}</span>
            <Icon
              name="chevronDown"
              className="size-4 group-data-[panel-open]:rotate-180 motion-safe:transition-transform"
            />
          </Disclosure.Trigger>
          <Disclosure.Panel>
            <pre className="pb-2 font-mono whitespace-pre-wrap text-foreground">{message}</pre>
          </Disclosure.Panel>
        </Disclosure.Root>
      )}
    </div>
  );
}

function CancelBuild({ build }: { readonly build: Build }) {
  const cancel = useCancelBuild(build.projectId);
  const [asking, setAsking] = useState(false);
  const gate = useCapability({
    action: "build.cancel",
    targets: { project: build.projectId, resource: build.id },
  });
  return (
    <>
      <GatedButton
        gate={gate}
        size="sm"
        className="pointer-coarse:h-10"
        variant="destructive"
        disabled={cancel.isSuccess}
        loading={cancel.isPending}
        onClick={() => setAsking(true)}
      >
        <Icon name="stop" /> {cancel.isSuccess ? "Cancelling…" : "Cancel build"}
      </GatedButton>
      {asking ? (
        <ConfirmDialog
          title="Cancel this build?"
          confirmLabel="Cancel build"
          cancelLabel="Keep build"
          pending={cancel.isPending}
          confirmDisabled={!gate.allowed}
          onClose={() => setAsking(false)}
          onConfirm={() => cancel.mutate(build.id, { onSettled: () => setAsking(false) })}
        >
          This stops the build of <strong>{buildLabel(build)}</strong>. You’ll need to rebuild to
          try again.
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function NewServer({ org, build }: { readonly org: string; readonly build: Build }) {
  const project = build.projectId;
  const gate = allOf([
    useCapability({ action: "unit.create", targets: { project } }),
    useCapability({ action: "unit.custom", targets: { project } }),
  ]);
  return (
    <GatedButton
      gate={gate}
      size="sm"
      variant="default"
      className="pointer-coarse:h-10"
      onClick={() => {
        draftFromBuild(build);
        navigate(paths.newServer(org, project));
      }}
    >
      <Icon name="server" /> New server
    </GatedButton>
  );
}

function BuildLog({ build }: { readonly build: Build }) {
  const log = useBuildLog(build.id);
  return (
    <Loaded query={log} className="m-4">
      {(data) => <Output log={data} live={isActive(build.state)} />}
    </Loaded>
  );
}

export function BuildLogSheet({
  org,
  build,
  gone = false,
  open,
  onOpenChange,
  onStarted,
}: {
  readonly org: string;
  readonly build: Build;
  /** The node refuses this build now: show what was read, offer nothing to do with it. */
  readonly gone?: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onStarted: (id: string) => void;
}) {
  const state = BUILD_STATES[build.state];
  return (
    <LogSheet
      open={open}
      onOpenChange={onOpenChange}
      title={sourceName(build.repository)}
      status={
        <Badge tone={state.tone} className="shrink-0">
          {/* The step is seen, not read out: the title keeps one name, and only the end is announced. */}
          <span aria-hidden>
            <BuildStateWord build={build} steady />
          </span>
          <span className="sr-only" role="status">
            {state.label}
          </span>
        </Badge>
      }
      description={
        <ScrollArea key={build.id} className="max-h-2/5 shrink-0 border-b">
          <div className="flex flex-col gap-1 px-4 pb-2">
            <LogSheetDescription>
              <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 font-mono">
                <GitBranch className="size-3.5 shrink-0" />
                <span className="truncate">{build.ref}</span>
              </span>
              {build.commit ? (
                <CopyableValue
                  className="pointer-coarse:min-h-9"
                  text={build.commit}
                  what="Commit"
                  shown={shortCommit(build.commit)}
                  truncate
                />
              ) : null}
              <span className="inline-flex items-center gap-3">
                <span>
                  Started <Time at={build.createdAt} />
                </span>
                <BuildDuration build={build} />
              </span>
            </LogSheetDescription>
            <BuildDetails build={build} />
            {build.state === "needs_attention" ? (
              <p className="text-xs text-warning-foreground">
                Review this build under Operations in{" "}
                <Link
                  to={paths.project(org, build.projectId, "history")}
                  className="rounded underline focus-ring"
                >
                  Activity
                </Link>
                .
              </p>
            ) : null}
          </div>
          {build.error ? (
            <ErrorDetail error={build.error} failed={build.state === "failed"} />
          ) : null}
        </ScrollArea>
      }
      footer={
        gone ? (
          <p className="mr-auto text-sm text-muted-foreground">
            This build is gone, or no longer yours to see.
          </p>
        ) : isActive(build.state) ? (
          <CancelBuild key={build.id} build={build} />
        ) : (
          <Fragment key={build.id}>
            <RebuildButton
              org={org}
              build={build}
              onStarted={onStarted}
              className="pointer-coarse:h-10"
            />
            {isDeployable(build) ? <NewServer org={org} build={build} /> : null}
          </Fragment>
        )
      }
    >
      <BuildLog key={`log-${build.id}`} build={build} />
    </LogSheet>
  );
}
