import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";

import type { Schemas } from "../api/client.ts";
import { runLogsQuery } from "../api/console.ts";
import { ConsoleLineRow } from "../console/ConsoleLine.tsx";
import { CopyButton } from "../ui/CopyButton.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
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

function LogLines({ lines }: { readonly lines: RunLogs["lines"] }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- opens the log scrolled to its last line, where a crash explains itself.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (box !== null && lines.length > 0) box.scrollTop = box.scrollHeight;
  }, [lines]);
  return (
    <ScrollArea
      viewportRef={viewportRef}
      role="log"
      aria-label="Run output"
      tabIndex={0}
      className="min-h-0 flex-1 rounded-md border border-border bg-background"
      viewportClassName="px-4 py-3 font-mono text-xs leading-relaxed"
    >
      {lines.map((line) => (
        <ConsoleLineRow key={line.seq} line={line} wrap stamps />
      ))}
    </ScrollArea>
  );
}

const cutNotice = (shown: number) =>
  `Showing the last ${shown} ${shown === 1 ? "line" : "lines"}. Earlier output was truncated or pruned.`;

function Logs({ logs }: { readonly logs: RunLogs }) {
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
      {notice?.kind === "cut" ? (
        <p className="text-xs text-muted-foreground">{cutNotice(notice.shown)}</p>
      ) : null}
      <LogLines lines={logs.lines} />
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
