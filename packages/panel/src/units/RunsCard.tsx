import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCapability } from "../api/capabilities.ts";
import { unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { LoadMore } from "../ui/LoadMore.tsx";
import { Duration, formatDuration, Time } from "../ui/Time.tsx";
import { RunLogsSheet } from "./RunLogsSheet.tsx";
import { describeRun, type RunDescription } from "./runs.ts";

function RunLogs({
  unit,
  run,
  view,
  canReadLogs,
}: {
  readonly unit: string;
  readonly run: Schemas["UnitRun"];
  readonly view: RunDescription;
  readonly canReadLogs: boolean;
}) {
  const [logsOpen, setLogsOpen] = useState(false);
  if (!canReadLogs) return null;
  if (!run.hasLogs)
    return (
      <span className="justify-self-end text-xs whitespace-nowrap text-muted-foreground">
        No saved logs
      </span>
    );
  return (
    <>
      <Button size="toolbar" className="justify-self-end" onClick={() => setLogsOpen(true)}>
        <Icon name="terminal" />
        Logs
      </Button>
      <RunLogsSheet unit={unit} run={run} view={view} open={logsOpen} onOpenChange={setLogsOpen} />
    </>
  );
}

function RunRow({
  unit,
  run,
  hasNewerRun,
  canReadLogs,
}: {
  readonly unit: string;
  readonly run: Schemas["UnitRun"];
  readonly hasNewerRun: boolean;
  readonly canReadLogs: boolean;
}) {
  const view = describeRun(run, hasNewerRun);
  const duration =
    run.exitedAt === null ? (
      <Duration since={run.startedAt} />
    ) : (
      <span className="tabular-nums">
        {formatDuration(run.startedAt, Date.parse(run.exitedAt))}
      </span>
    );
  return (
    <li className="grid grid-cols-label-value items-center gap-x-4 gap-y-1 px-4 py-3 text-sm sm:grid-cols-run">
      <div className="flex min-w-0 flex-col gap-1">
        <Badge tone={view.tone} className="self-start">
          {view.label}
        </Badge>
        {view.detail === null ? null : (
          <p className="text-xs text-muted-foreground">{view.detail}</p>
        )}
      </div>
      <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:justify-end">
        <span>
          Started <Time at={run.startedAt} />
        </span>
        {run.exitedAt === null ? (
          <span>Up for {duration}</span>
        ) : (
          <>
            <span>Ran for {duration}</span>
            {/* On a phone the start and the length say when it ended, on one line. */}
            <span className="max-sm:hidden">
              Ended <Time at={run.exitedAt} />
            </span>
          </>
        )}
      </div>
      <RunLogs unit={unit} run={run} view={view} canReadLogs={canReadLogs} />
    </li>
  );
}

export function RunsCard({ unit }: { readonly unit: string }) {
  const runs = useInfiniteQuery(unitRunsQuery(unit));
  const logs = useCapability({ action: "console.read", targets: { unit } });
  return (
    <>
      <Loaded query={runs} className="m-4">
        {(data) => {
          const list = data.pages.flatMap((page) => page.runs);
          return list.length === 0 ? (
            <EmptyState icon="history" title="No runs yet" />
          ) : (
            <ul aria-label="Run history" className="divide-y divide-border/60">
              {list.map((run, index) => (
                <RunRow
                  key={run.id}
                  unit={unit}
                  run={run}
                  hasNewerRun={index > 0}
                  canReadLogs={logs.allowed}
                />
              ))}
            </ul>
          );
        }}
      </Loaded>
      <LoadMore query={runs} />
    </>
  );
}
