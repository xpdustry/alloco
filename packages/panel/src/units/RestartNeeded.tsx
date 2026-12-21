import { ChevronRight, Power, RotateCcw } from "lucide-react";

import type { Schemas } from "../api/client.ts";
import { BulletList } from "../ui/BulletList.tsx";
import { Callout } from "../ui/Callout.tsx";
import { cn } from "../ui/cn.ts";
import { Badge } from "../ui/reui/badge.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import {
  restartAreas,
  restartHint,
  restartLabel,
  restartNoteText,
  restartSummary,
} from "./restart.ts";

type Unit = Pick<Schemas["Unit"], "id" | "name" | "config">;

const reasonsOf = (unit: Unit) =>
  unit.config?.pendingRestart === true ? unit.config.pendingRestartReasons : null;

export function RestartNotice({
  unit,
  mobile,
  onReview,
}: {
  readonly unit: Unit;
  readonly mobile: boolean;
  readonly onReview: () => void;
}) {
  const reasons = reasonsOf(unit);
  if (reasons === null) return null;
  const Glyph = mobile ? Power : RotateCcw;
  return (
    <button
      type="button"
      data-screen-notice=""
      aria-haspopup="dialog"
      onClick={onReview}
      className={cn(
        "flex w-full shrink-0 items-center bg-warning/10 font-medium text-warning-foreground focus-ring-inset hover:bg-warning/15 active:bg-warning/20 tight:hidden",
        mobile
          ? // Against the header and both edges, whatever margin the screen has.
            "-mx-(--page-gutter,0px) -mt-(--page-gutter,0px) min-h-11 w-auto gap-2 border-b px-4 text-sm"
          : "mb-(--page-tab-margin) min-h-10.5 gap-1 rounded-lg border border-warning/25 px-3 text-sm pointer-coarse:min-h-11",
      )}
    >
      <Glyph aria-hidden className={mobile ? "size-4" : "size-3.5"} />
      {restartLabel(reasons)}
      <span className="ml-auto inline-flex items-center gap-1 text-xs text-foreground">
        Review
        <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
      </span>
    </button>
  );
}

export function RestartChanges({
  reasons,
}: {
  readonly reasons: ReadonlyArray<Schemas["PendingRestartReason"]>;
}) {
  const areas = restartAreas(reasons);
  if (areas.length === 0) return <p>The next restart applies saved changes.</p>;
  const hint = restartHint(reasons);
  return (
    <div className="flex flex-col gap-2">
      <p>Changes on restart</p>
      <BulletList
        label="Changes on restart"
        lines={areas.map((area) => area.charAt(0).toUpperCase() + area.slice(1))}
      />
      {hint === null ? null : <p>{hint}</p>}
    </div>
  );
}

export function RestartBadge({
  unit,
  className,
}: {
  readonly unit: Unit;
  readonly className?: string;
}) {
  const reasons = reasonsOf(unit);
  if (reasons === null) return null;
  return (
    <Tooltip content={restartSummary(reasons)}>
      <Badge variant="warning-light" className={cn("gap-1", className)}>
        <RotateCcw aria-hidden className="size-3" />
        {restartLabel(reasons)}
      </Badge>
    </Tooltip>
  );
}

/** Advisories the next restart settles on its own: never a warning, and never an alert. */
export function RestartNotes({ unit }: { readonly unit: Unit }) {
  const notes = unit.config?.restartNotes ?? [];
  return notes.map((note) => (
    <Callout key={note.code} tone="info">
      {restartNoteText(note)}
    </Callout>
  ));
}
