import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { runLogsQuery } from "../api/console.ts";
import { answered, remoteOf } from "../api/remote.ts";
import { ConsoleLineRow } from "../console/ConsoleLine.tsx";
import { useLogSearch, useLogViewport, type LogSearch } from "../console/LogFind.tsx";
import { LogTools } from "../console/LogTools.tsx";
import { LogArea, useLogLook, type LogLook } from "../console/LogView.tsx";
import { Badge } from "../ui/Badge.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Remote } from "../ui/Loaded.tsx";
import { LogNotice, LogSheet, LogSheetDescription } from "../ui/LogSheet.tsx";
import { Time } from "../ui/Time.tsx";
import { logsNotice, type RunDescription } from "./runs.ts";

type RunLogs = Schemas["RunLogs"];

function LogLines({
  lines,
  look,
  search,
}: {
  readonly search: LogSearch;
  readonly lines: RunLogs["lines"];
  readonly look: LogLook;
}) {
  const [follow, setFollow] = useState(true);
  const { viewportRef, onScroll } = useLogViewport(follow, setFollow, search);
  return (
    <LogArea
      wrap={look.wrap}
      label="Run output"
      viewportRef={viewportRef}
      onScroll={onScroll}
      className="flex-1 overflow-hidden bg-background"
    >
      {lines.map((line) => (
        <ConsoleLineRow
          key={line.seq}
          line={line}
          matches={search.byLine.get(line.seq)}
          current={search.current?.seq === line.seq ? search.current.from : undefined}
          wrap={look.wrap}
          stamps={look.stamps}
        />
      ))}
    </LogArea>
  );
}

const cutNotice = (shown: number) =>
  `Showing the last ${shown} ${shown === 1 ? "line" : "lines"}. Earlier output was truncated or pruned.`;

function Logs({
  logs,
  look,
  search,
}: {
  readonly logs: RunLogs;
  readonly look: LogLook;
  readonly search: LogSearch;
}) {
  const notice = logsNotice(logs);
  if (notice?.kind === "aged_out") {
    return (
      <EmptyState icon="history" title="Logs no longer available">
        Older console output has been pruned from the buffer.
      </EmptyState>
    );
  }
  if (notice?.kind === "silent") {
    return <EmptyState icon="terminal" title="No output recorded for this run" />;
  }
  return (
    <>
      {notice?.kind === "cut" ? <LogNotice>{cutNotice(notice.shown)}</LogNotice> : null}
      <LogLines lines={logs.lines} look={look} search={search} />
    </>
  );
}

export function SavedLogs({
  unit,
  run,
  children,
  detail,
}: {
  readonly unit: string;
  readonly run: string;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
}) {
  const logs = useQuery(runLogsQuery(unit, run));
  const read = remoteOf(logs, (data) => data);
  const lines = answered(read) ? read.data.lines : [];
  const look = useLogLook();
  const search = useLogSearch(lines);
  return (
    <>
      <LogTools look={look} search={search} lines={lines}>
        {children}
      </LogTools>
      {detail}
      <Remote data={read} retrying={logs.isFetching} className="m-4">
        {(data) => <Logs logs={data} look={look} search={search} />}
      </Remote>
    </>
  );
}

export type RunSummary = Pick<Schemas["UnitRun"], "id"> &
  Partial<Pick<Schemas["UnitRun"], "startedAt" | "exitedAt">>;

export function RunLogsSheet({
  unit,
  run,
  view,
  open,
  onOpenChange,
}: {
  readonly unit: string;
  readonly run: RunSummary;
  readonly view: RunDescription;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <LogSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Run logs"
      status={
        <Badge tone={view.tone} className="shrink-0">
          {view.label}
        </Badge>
      }
      description={
        <div className="shrink-0 border-b px-4 pb-2">
          <LogSheetDescription>
            {run.startedAt === undefined ? (
              <span className="font-mono">{run.id}</span>
            ) : (
              <>
                <span>
                  Started <Time at={run.startedAt} />
                  {run.exitedAt == null ? (
                    ", still running."
                  ) : (
                    <>
                      , ended <Time at={run.exitedAt} />.
                    </>
                  )}
                </span>
                {view.detail === null ? null : <span>{view.detail}.</span>}
              </>
            )}
          </LogSheetDescription>
        </div>
      }
    >
      <SavedLogs unit={unit} run={run.id}>
        <span className="flex items-center gap-2 pl-1 text-xs font-medium">
          <Icon name="terminal" className="size-4 text-muted-foreground" />
          Output
        </span>
      </SavedLogs>
    </LogSheet>
  );
}
