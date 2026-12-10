import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";

import type { Schemas } from "../api/client.ts";
import { runLogsQuery } from "../api/console.ts";
import { ConsoleLineRow } from "../console/ConsoleLine.tsx";
import { LogArea, LogToggles, useLogLook, type LogLook } from "../console/LogView.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "../ui/shadcn/sheet.tsx";
import { Time } from "../ui/Time.tsx";
import { logsNotice, logsText, type RunDescription } from "./runs.ts";

type RunLogs = Schemas["RunLogs"];

function LogLines({ lines, look }: { readonly lines: RunLogs["lines"]; readonly look: LogLook }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- opens the log scrolled to its last line, where a crash explains itself.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (box !== null && lines.length > 0) box.scrollTop = box.scrollHeight;
  }, [lines]);
  return (
    <LogArea
      wrap={look.wrap}
      label="Run output"
      viewportRef={viewportRef}
      className="flex-1 overflow-hidden rounded-md border border-border bg-background"
    >
      {lines.map((line) => (
        <ConsoleLineRow key={line.seq} line={line} wrap={look.wrap} stamps={look.stamps} />
      ))}
    </LogArea>
  );
}

const cutNotice = (shown: number) =>
  `Showing the last ${shown} ${shown === 1 ? "line" : "lines"}. Earlier output was truncated or pruned.`;

function Logs({ logs }: { readonly logs: RunLogs }) {
  const notice = logsNotice(logs);
  const look = useLogLook();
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
      <div className="flex min-h-8 items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {notice?.kind === "cut" ? cutNotice(notice.shown) : null}
        </p>
        <div className="flex shrink-0 items-center gap-1">
          <LogToggles look={look} />
        </div>
      </div>
      <LogLines lines={logs.lines} look={look} />
    </>
  );
}

function LogsBody({ unit, run }: { readonly unit: string; readonly run: string }) {
  const logs = useQuery(runLogsQuery(unit, run));
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
        <Loaded query={logs}>{(data) => <Logs logs={data} />}</Loaded>
      </div>
      <SheetFooter className="flex-row flex-wrap justify-end border-t">
        {logs.data === undefined || logs.data.lines.length === 0 ? null : (
          <CopyButton text={logsText(logs.data.lines)} what="Logs">
            Copy logs
          </CopyButton>
        )}
      </SheetFooter>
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
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-3xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>Run logs: {view.label}</SheetTitle>
          <SheetDescription>
            {run.startedAt === undefined ? (
              run.id
            ) : (
              <>
                Started <Time at={run.startedAt} />
                {run.exitedAt == null ? (
                  ", still running"
                ) : (
                  <>
                    , ended <Time at={run.exitedAt} />
                  </>
                )}
                {view.detail === null ? "" : `. ${view.detail}.`}
              </>
            )}
          </SheetDescription>
        </SheetHeader>
        {open ? <LogsBody unit={unit} run={run.id} /> : null}
      </SheetContent>
    </Sheet>
  );
}
