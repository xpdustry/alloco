import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Activity, Archive, ArrowUpRight, ChevronRight, Settings } from "lucide-react";

import { useCapability } from "../api/capabilities.ts";
import { unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { rowsOf, useConsole } from "../api/console.ts";
import { historyQuery } from "../api/operations.ts";
import { backupsQuery } from "../api/storage.ts";
import { isRestorePoint } from "../backups/BackupFilter.tsx";
import { ConsoleLineRow, HoleRow } from "../console/ConsoleLine.tsx";
import { interactive } from "../console/interactive.ts";
import { useLogLook } from "../console/LogView.tsx";
import { summarize } from "../history/timeline.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Time } from "../ui/Time.tsx";
import { isActive } from "./UnitState.tsx";

type Unit = Schemas["Unit"];

const CLOSED_REASON: Readonly<Record<"expired" | "forbidden", string>> = {
  expired: "Session expired. Sign in again.",
  forbidden: "You no longer have access to this console.",
};

const PREVIEW_LINES = 6;

const useLatestSavedRun = (unit: string, enabled: boolean) => {
  const reads = useCapability({ action: "power.read", targets: { unit } });
  const runs = useInfiniteQuery({
    ...unitRunsQuery(unit),
    enabled: enabled && reads.allowed,
    retry: false,
  });
  const first = runs.data?.pages[0];
  if (!enabled || !reads.allowed || first === undefined) return undefined;
  return first.runs.find((run) => run.exitedAt !== null && run.hasLogs);
};

/**
 * Compact flat console/logs preview for mobile Overview. Mount it only when console.read is granted
 * or `pending`, when it holds the preview's place without reading anything.
 */
export function MobileConsolePreview({
  org,
  unit,
  pending,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly pending: boolean;
}) {
  const active = isActive(unit.observedState);
  const title = active ? (interactive(unit) ? "Console" : "Logs") : "Last run";
  const saved = useLatestSavedRun(unit.id, !active && !pending);
  if (!active && !saved) return null;
  const path = paths.server(org, unit.id, "console");
  return (
    <section aria-label={title} className="min-w-0 border-b border-border">
      <div className="flex min-h-11 items-center justify-between gap-2 px-4 pt-2 pb-1">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <Link
          to={saved ? `${path}?run=${encodeURIComponent(saved.id)}` : path}
          className="inline-flex min-h-9 items-center gap-1 rounded-sm px-1 text-xs font-medium text-muted-foreground focus-ring hover:text-foreground"
        >
          Open
          <ArrowUpRight className="size-3.5" aria-hidden />
        </Link>
      </div>
      {!active ? null : pending ? (
        <div className={cn(PREVIEW, "text-muted-foreground")}>Connecting…</div>
      ) : (
        <LivePreview unit={unit.id} />
      )}
    </section>
  );
}

/** As tall empty as full, so the rows below stay where they are while lines come in. */
const PREVIEW = "h-33.5 px-4 pb-3.5 text-xs";

function LivePreview({ unit }: { readonly unit: string }) {
  const { lines, holes, status, notice } = useConsole(unit);
  const { wrap, stamps } = useLogLook();
  const rows = rowsOf(lines, holes).slice(-PREVIEW_LINES);
  return (
    <div className={cn(PREVIEW, "flex flex-col gap-1 font-mono leading-relaxed")}>
      {status.kind === "closed" ? (
        <p role="status" className="font-sans text-xs text-warning-foreground">
          {CLOSED_REASON[status.reason]}
        </p>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-start gap-1.5 font-sans text-xs text-muted-foreground">
          <p>{status.kind === "connecting" ? "Connecting…" : "No output yet"}</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 animate-in flex-col justify-end overflow-x-auto overflow-y-hidden duration-200 fade-in motion-reduce:animate-none [&>*]:shrink-0">
          {rows.map((row) =>
            row.kind === "line" ? (
              <ConsoleLineRow key={row.line.seq} line={row.line} wrap={wrap} stamps={stamps} />
            ) : (
              <HoleRow key={`hole-${row.hole.from}`} hole={row.hole} />
            ),
          )}
        </div>
      )}
      {notice === null || status.kind === "closed" ? null : (
        <p role="status" className="font-sans text-xs text-warning-foreground">
          {notice}
        </p>
      )}
    </div>
  );
}

const latestBackupAt = (unit: Unit, backups: ReadonlyArray<Schemas["Backup"]>): string | null => {
  if (unit.config === null) return null;
  const ids = new Set(unit.config.mounts.map((mount) => mount.volumeId));
  let newest: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const backup of backups) {
    if (!isRestorePoint(backup) || !ids.has(backup.volume.id)) continue;
    const at = Date.parse(backup.createdAt);
    if (Number.isFinite(at) && at > newestMs) {
      newestMs = at;
      newest = backup.createdAt;
    }
  }
  return newest;
};

function MobileBackupsRow({
  org,
  unit,
  allowed,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly allowed: boolean;
}) {
  const backups = useQuery({ ...backupsQuery(unit.projectId), enabled: allowed, retry: false });
  const latest =
    !allowed || backups.data === undefined ? null : latestBackupAt(unit, backups.data.backups);
  return (
    <Link
      to={paths.server(org, unit.id, "backups")}
      className="flex min-h-12 items-center gap-3 px-4 py-2.5 text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
    >
      <Archive className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">Backups</span>
      {latest === null ? null : (
        <Time at={latest} className="text-xs font-normal text-muted-foreground no-underline" />
      )}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
  );
}

function MobileActivityRow({ org, unit }: { readonly org: string; readonly unit: Unit }) {
  const history = useInfiniteQuery(historyQuery(`unit:${unit.id}`));
  const first = history.data?.pages[0];
  const latest = first === undefined ? undefined : summarize(first.entries)[0];
  return (
    <Link
      to={paths.server(org, unit.id, "history")}
      className="flex min-h-12 items-center gap-3 px-4 py-2.5 text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
    >
      <Activity className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">Activity</span>
      {latest === undefined ? null : (
        <Time at={latest.at} className="text-xs font-normal text-muted-foreground no-underline" />
      )}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Link>
  );
}

/** Flat quick-jump rows for Backups, Activity, and Settings on mobile Overview. */
export function MobileOverviewLinks({
  org,
  unit,
  backupsShown,
  backupsAllowed,
  settingsShown,
}: {
  readonly org: string;
  readonly unit: Unit;
  readonly backupsShown: boolean;
  readonly backupsAllowed: boolean;
  readonly settingsShown: boolean;
}) {
  return (
    <nav aria-label="Quick sections" className="divide-y divide-border border-b border-border">
      {backupsShown ? <MobileBackupsRow org={org} unit={unit} allowed={backupsAllowed} /> : null}
      <MobileActivityRow org={org} unit={unit} />
      {settingsShown ? (
        <Link
          to={paths.server(org, unit.id, "settings")}
          className="flex min-h-12 items-center gap-3 px-4 py-2.5 text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
        >
          <Settings className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate">Settings</span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </Link>
      ) : null}
    </nav>
  );
}
