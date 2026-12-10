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
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { Input } from "../ui/Field.tsx";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { Loaded } from "../ui/Loaded.tsx";
import { Spinner } from "../ui/shadcn/spinner.tsx";
import { useNow } from "../ui/Time.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { afterClick, groupLogDays, isFiltered } from "./LogLevels.ts";
import { LogLine } from "./LogLine.tsx";

type Counts = Schemas["SystemLogCounts"];
type Entry = Schemas["SystemLogEntry"];
type Levels = ReadonlyArray<LogLevel>;

/** Typing pauses this long before the search runs; Enter and clearing run it at once. */
const SEARCH_PAUSE_MS = 250;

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
    on: "border-info/40 bg-info/12 text-info-foreground",
  },
  WARN: {
    name: "Warnings",
    icon: "alert",
    count: "warn",
    on: "border-warning/40 bg-warning/12 text-warning-foreground",
  },
  ERROR: {
    name: "Errors",
    icon: "error",
    count: "error",
    on: "border-destructive/40 bg-destructive/12 text-destructive-foreground",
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
      <button
        type="button"
        disabled={disabled}
        aria-pressed={!disabled && pressed}
        aria-label={count === undefined ? look.name : `${look.name}: ${count}`}
        className={cn(
          "inline-flex size-7 items-center justify-center rounded-md border focus-ring transition-colors select-none focus-visible:border-ring",
          disabled
            ? "cursor-not-allowed border-border/50 text-muted-foreground/30"
            : pressed
              ? look.on
              : "border-input text-muted-foreground hover:text-foreground",
        )}
        onClick={(event) => onClick(event.detail)}
      >
        <Icon name={look.icon} className="size-3.5" />
      </button>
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
    <div role="group" aria-label="Levels" className="flex shrink-0 gap-1">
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

function SearchField({
  draft,
  onType,
  onRun,
  onClear,
}: {
  readonly draft: string;
  readonly onType: (text: string) => void;
  readonly onRun: () => void;
  readonly onClear: () => void;
}) {
  const empty = draft === "";
  return (
    <form
      role="search"
      className="relative flex min-w-0 flex-1 items-center sm:max-w-sm"
      onSubmit={(event) => {
        event.preventDefault();
        onRun();
      }}
    >
      <Icon
        name="search"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="text"
        enterKeyHint="search"
        aria-label="Search the log"
        placeholder="Search…"
        className={cn("h-7 pl-8 text-xs md:text-xs", !empty && "pr-7")}
        value={draft}
        onChange={(event) => onType(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !empty) onClear();
        }}
      />
      {empty ? null : (
        <button
          type="button"
          aria-label="Clear search"
          className="absolute top-1/2 right-0.5 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground focus-ring hover:bg-accent hover:text-foreground"
          onClick={onClear}
        >
          <Icon name="close" className="size-3.5" />
        </button>
      )}
    </form>
  );
}

interface Pages {
  readonly hasNextPage: boolean;
  readonly isFetchingNextPage: boolean;
  readonly isFetchNextPageError: boolean;
  readonly fetchNextPage: () => Promise<unknown>;
}

/** Reads the next older page once the list's end nears the scroll container's edge. */
function NextPage({ logs }: { readonly logs: Pages }) {
  const watch = (node: HTMLDivElement | null) => {
    if (node === null) return;
    const observer = new IntersectionObserver(
      ([seen]) => {
        if (seen?.isIntersecting === true && !logs.isFetchingNextPage) void logs.fetchNextPage();
      },
      { root: node.closest('[data-slot="scroll-area-viewport"]'), rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  };
  return (
    <div
      ref={watch}
      className="flex h-10 items-center justify-center gap-2 border-t text-2xs text-muted-foreground"
    >
      {logs.isFetchingNextPage ? (
        <>
          <Spinner className="size-3.5" />
          Loading older lines
        </>
      ) : null}
    </div>
  );
}

function Footer({ logs }: { readonly logs: Pages }) {
  if (logs.isFetchNextPageError) {
    return (
      <div className="flex items-center justify-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
        Could not load older lines.
        <Button size="xs" variant="outline" onClick={() => void logs.fetchNextPage()}>
          Retry
        </Button>
      </div>
    );
  }
  if (logs.hasNextPage) return <NextPage logs={logs} />;
  return (
    <p className="border-t px-3 py-2.5 text-center text-2xs text-muted-foreground">
      Beginning of the retained log
    </p>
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
              <div className="sticky top-11 z-5 flex h-7.5 items-center gap-2 border-b border-l-2 border-b-border border-l-muted-foreground/50 bg-secondary/90 pr-3 pl-2.5 text-2xs backdrop-blur-xs">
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
      <Footer logs={logs} />
    </div>
  );
}

/** The search as typed, and the one running: typing runs it after a pause, Enter at once. */
const useSearch = () => {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
  const run = (text: string) => {
    clearTimeout(pause.current);
    setSearch(text.trim());
  };
  const type = (text: string) => {
    setDraft(text);
    clearTimeout(pause.current);
    if (text.trim() === "") setSearch("");
    else pause.current = setTimeout(() => setSearch(text.trim()), SEARCH_PAUSE_MS);
  };
  const clear = () => {
    setDraft("");
    run("");
  };
  return { draft, search, type, run: () => run(draft), clear };
};

export function LogsTab() {
  const client = useQueryClient();
  const [levels, setLevels] = useState<Levels>(LOG_LEVELS);
  const [wrap, setWrap] = useState(false);
  const search = useSearch();
  const top = useRef<HTMLDivElement>(null);
  const filter: LogFilter = { levels, search: search.search };
  const logs = useInfiniteQuery(systemLogsQuery(filter));
  const refreshing = logs.isFetching && !logs.isFetchingNextPage;

  return (
    <Card>
      <div
        ref={top}
        className="sticky top-0 z-10 flex h-11 min-w-0 items-center gap-1.5 border-b bg-card px-2 sm:gap-2 sm:px-2.5"
      >
        <LevelToggles levels={levels} counts={logs.data?.pages[0]?.counts} onChange={setLevels} />
        <SearchField
          draft={search.draft}
          onType={search.type}
          onRun={search.run}
          onClear={search.clear}
        />
        <span className="hidden flex-1 sm:block" />
        <Tooltip content="Wrap long lines">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Wrap long lines"
            aria-pressed={wrap}
            className="aria-pressed:bg-muted aria-pressed:text-foreground aria-pressed:ring-1 aria-pressed:ring-input"
            onClick={() => setWrap((current) => !current)}
          >
            <Icon name="wrap" />
          </Button>
        </Tooltip>
        <Tooltip content="Refresh">
          <Button
            size="icon-sm"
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
      </div>
      <Loaded query={logs} className="m-4">
        {(loaded) => (
          <Lines
            entries={loaded.pages.flatMap((page) => page.entries)}
            filtered={isFiltered(levels, search.search)}
            needle={search.search}
            wrap={wrap}
            stale={logs.isPlaceholderData}
            logs={logs}
            onShowEverything={() => {
              search.clear();
              setLevels(LOG_LEVELS);
            }}
          />
        )}
      </Loaded>
    </Card>
  );
}
