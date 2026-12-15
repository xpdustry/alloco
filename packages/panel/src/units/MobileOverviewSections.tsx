import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  Activity,
  Archive,
  ArrowUpRight,
  ChevronRight,
  Settings,
  type LucideIcon,
} from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { rowsOf, useConsole } from "../api/console.ts";
import { historyQuery } from "../api/operations.ts";
import { backupsQuery } from "../api/storage.ts";
import { isRestorePoint } from "../backups/BackupFilter.tsx";
import { ConsoleLineRow, HoleRow } from "../console/ConsoleLine.tsx";
import { consoleNotice } from "../console/ConsoleTab.tsx";
import { consoleOf } from "../console/interactive.ts";
import { useLogLook } from "../console/LogView.tsx";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { cn } from "../ui/cn.ts";
import { Time } from "../ui/Time.tsx";

type Unit = Schemas["Unit"];

const PREVIEW_LINES = 6;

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
  const title = consoleOf(unit).label;
  return (
    <section aria-label={title} className="min-w-0 border-b border-border">
      <Link
        to={paths.server(org, unit.id, "console")}
        className="flex min-h-11 items-center justify-between gap-2 px-4 focus-ring-inset active:bg-accent"
      >
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
          Open
          <ArrowUpRight className="size-3.5" aria-hidden />
        </span>
      </Link>
      {pending ? (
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
  const message = consoleNotice(status, notice);
  const rows = rowsOf(lines, holes).slice(-PREVIEW_LINES);
  return (
    <div className={cn(PREVIEW, "flex flex-col gap-1 font-mono leading-relaxed")}>
      {status.kind === "closed" || (rows.length === 0 && message !== null) ? (
        <p role="status" className="font-sans text-xs text-warning-foreground">
          {message}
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
      {rows.length === 0 || message === null || status.kind === "closed" ? null : (
        <p role="status" className="font-sans text-xs text-warning-foreground">
          {message}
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

function QuickSection({
  to,
  icon: Icon,
  label,
  at,
}: {
  readonly to: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly at?: string | null;
}) {
  return (
    <Link
      to={to}
      className="flex min-h-12 items-center gap-3 px-4 py-2.5 text-sm font-medium text-foreground focus-ring-inset active:bg-accent"
    >
      <Icon className="size-4.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {at == null ? null : (
        <Time at={at} className="text-xs font-normal text-muted-foreground no-underline" />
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
  const history = useInfiniteQuery(historyQuery(`unit:${unit.id}`));
  const backups = useQuery({
    ...backupsQuery(unit.projectId),
    enabled: backupsShown && backupsAllowed,
    retry: false,
  });
  const latestBackup =
    backupsAllowed && backups.data ? latestBackupAt(unit, backups.data.backups) : null;
  return (
    <nav aria-label="Quick sections" className="divide-y divide-border border-b border-border">
      {backupsShown ? (
        <QuickSection
          to={paths.server(org, unit.id, "backups")}
          icon={Archive}
          label="Backups"
          at={latestBackup}
        />
      ) : null}
      <QuickSection
        to={paths.server(org, unit.id, "history")}
        icon={Activity}
        label="Activity"
        at={history.data?.pages[0]?.entries[0]?.at ?? null}
      />
      {settingsShown ? (
        <QuickSection
          to={paths.server(org, unit.id, "settings")}
          icon={Settings}
          label="Settings"
        />
      ) : null}
    </nav>
  );
}
