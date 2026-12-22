import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import type { Schemas } from "../api/client.ts";
import {
  LOG_LEVELS,
  type LogFilter,
  type LogLevel,
  refreshSystemLogs,
  systemLogsQuery,
} from "../api/system.ts";
import { LogToggles, useLogLook } from "../console/LogView.tsx";
import { Button } from "../ui/Button.tsx";
import { Pane, PaneBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { OlderPages, type Pages } from "../ui/OlderPages.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { useSearch } from "../ui/search.ts";
import { useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { afterClick, groupLogDays, isFiltered } from "./LogLevels.ts";
import { LogLine } from "./LogLine.tsx";

type Counts = Schemas["SystemLogCounts"];
type Entry = Schemas["SystemLogEntry"];
type Levels = ReadonlyArray<LogLevel>;

interface LevelLook {
  readonly name: string;
  readonly icon: IconName;
  readonly count: keyof Counts;
  readonly on: string;
}

const LEVEL_LOOK: Readonly<Record<LogLevel, LevelLook>> = {
  DEBUG: {
    name: "Debug",
    icon: "bug",
    count: "debug",
    on: "border-border bg-muted text-foreground",
  },
  INFO: {
    name: "Info",
    icon: "info",
    count: "info",
    on: "border-info-border bg-info-surface text-info-foreground",
  },
  WARN: {
    name: "Warnings",
    icon: "alert",
    count: "warn",
    on: "border-warning-border bg-warning-surface text-warning-foreground",
  },
  ERROR: {
    name: "Errors",
    icon: "error",
    count: "error",
    on: "border-destructive-border bg-destructive-surface text-destructive-foreground",
  },
};

const tooltipOf = (look: LevelLook, count: number | undefined, disabled: boolean) => {
  if (disabled) return `${look.name} (none)`;
  const suffix = count === undefined ? "" : ` (${count.toLocaleString("en")})`;
  return `${look.name}${suffix}. Double-click to solo.`;
};

function LevelToggle({
  look,
  pressed,
  disabled,
  count,
  onClick,
}: {
  readonly look: LevelLook;
  readonly pressed: boolean;
  readonly disabled: boolean;
  readonly count: number | undefined;
  readonly onClick: (detail: number) => void;
}) {
  return (
    <Tooltip content={tooltipOf(look, count, disabled)}>
      <Button
        type="button"
        variant="ghost"
        size="toolbar-icon"
        disabled={disabled}
        aria-pressed={!disabled && pressed}
        aria-label={count === undefined ? look.name : `${look.name}: ${count}`}
        className={cn(
          disabled
            ? "cursor-not-allowed border-border/50 text-muted-foreground/30"
            : pressed
              ? look.on
              : "border-input text-muted-foreground hover:text-foreground",
        )}
        onClick={(event) => onClick(event.detail)}
      >
        <Icon name={look.icon} className="size-3.5" />
      </Button>
    </Tooltip>
  );
}

function LevelToggles({
  levels,
  counts,
  onChange,
}: {
  readonly levels: Levels;
  readonly counts: Counts | undefined;
  readonly onChange: (levels: Levels) => void;
}) {
  // A double-click solos from the levels as they were before its first click toggled one.
  const beforeClick = useRef(levels);
  const isDisabled = (level: LogLevel) =>
    (counts === undefined || counts[LEVEL_LOOK[level].count] === 0) &&
    !(levels.length === 1 && levels[0] === level);
  const available = LOG_LEVELS.filter((level) => !isDisabled(level));
  return (
    <div role="group" aria-label="Levels" className="flex shrink-0 toolbar-icons phone:mr-auto">
      {LOG_LEVELS.map((level) => {
        const disabled = isDisabled(level);
        return (
          <LevelToggle
            key={level}
            look={LEVEL_LOOK[level]}
            pressed={levels.includes(level)}
            disabled={disabled}
            count={counts?.[LEVEL_LOOK[level].count]}
            onClick={(detail) => {
              if (detail < 2) beforeClick.current = levels;
              onChange(
                afterClick(
                  levels,
                  beforeClick.current,
                  level,
                  detail,
                  available.length === 0 ? LOG_LEVELS : available,
                ),
              );
            }}
          />
        );
      })}
    </div>
  );
}

function Lines({
  entries,
  filtered,
  needle,
  wrap,
  stale,
  logs,
  onShowEverything,
}: {
  readonly entries: ReadonlyArray<Entry>;
  readonly filtered: boolean;
  readonly needle: string;
  readonly wrap: boolean;
  readonly stale: boolean;
  readonly logs: Pages;
  readonly onShowEverything: () => void;
}) {
  const now = useNow();
  if (entries.length === 0) {
    return (
      <EmptyState
        icon="terminal"
        title={filtered ? "No log lines match" : "No log lines yet"}
        className="m-4"
        action={
          filtered ? (
            <Button size="sm" variant="outline" onClick={onShowEverything}>
              Show every line
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <div className={cn(stale && "opacity-60 transition-opacity")}>
      <div role="list" aria-label="Log lines, newest first">
        {groupLogDays(entries, now).map((group) => (
          <div key={group.key} className="relative">
            {group.heading === null ? null : (
              <div className="sticky top-log-bar z-5 flex h-7.5 items-center gap-2 border-b border-l-2 border-b-border border-l-muted-foreground/50 bg-secondary/90 pr-3 pl-2.5 text-2xs backdrop-blur-xs">
                <Icon name="calendar" className="size-3.5 text-muted-foreground" />
                <span className="font-semibold text-foreground">{group.heading.label}</span>
                <span className="text-muted-foreground">{group.heading.date}</span>
              </div>
            )}
            {group.rows.map(({ entry, key }) => (
              <div role="listitem" key={key}>
                <LogLine entry={entry} needle={needle} wrap={wrap} />
              </div>
            ))}
          </div>
        ))}
      </div>
      <OlderPages pages={logs} noun="lines" end="Beginning of the retained log" />
    </div>
  );
}

export function LogsTab() {
  const client = useQueryClient();
  const [levels, setLevels] = useState<Levels>(LOG_LEVELS);
  const look = useLogLook();
  const search = useSearch();
  const top = useRef<HTMLDivElement>(null);
  const filter: LogFilter = { levels, search: search.search };
  const logs = useInfiniteQuery(systemLogsQuery(filter));
  const refreshing = logs.isFetching && !logs.isFetchingNextPage;

  return (
    <Pane>
      <PaneBar
        ref={top}
        className="sticky top-screen z-10 log-bar min-w-0 bg-card phone:flex-wrap phone:bg-background"
      >
        <form
          role="search"
          className="min-w-0 flex-1 phone:basis-full phone:pointer-coarse:mr-1.5 desk:mr-auto desk:max-w-sm"
          onSubmit={(event) => {
            event.preventDefault();
            search.run();
          }}
        >
          <QuickFilter
            label="Search the log"
            placeholder="Search…"
            value={search.draft}
            onChange={search.type}
          />
        </form>
        <LevelToggles levels={levels} counts={logs.data?.pages[0]?.counts} onChange={setLevels} />
        <LogToggles look={look} stamps={false} />
        <Tooltip content="Refresh">
          <Button
            size="toolbar-icon"
            variant="ghost"
            aria-label="Refresh"
            aria-busy={refreshing}
            onClick={() => {
              top.current?.scrollIntoView({ block: "nearest" });
              void refreshSystemLogs(client, filter);
            }}
          >
            <Icon
              name="refresh"
              className={cn(refreshing && "animate-spin motion-reduce:animate-none")}
            />
          </Button>
        </Tooltip>
      </PaneBar>
      <Loaded query={logs} className="m-4">
        {(loaded) => (
          <Lines
            entries={loaded.pages.flatMap((page) => page.entries)}
            filtered={isFiltered(levels, search.search)}
            needle={search.search}
            wrap={look.wrap}
            stale={logs.isPlaceholderData}
            logs={logs}
            onShowEverything={() => {
              search.clear();
              setLevels(LOG_LEVELS);
            }}
          />
        )}
      </Loaded>
    </Pane>
  );
}
