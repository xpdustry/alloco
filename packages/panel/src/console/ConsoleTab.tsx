import { useInfiniteQuery } from "@tanstack/react-query";
import { Check, ChevronDown, CornerDownLeft, Maximize2, Pin, SquareTerminal } from "lucide-react";
import { useEffect, useId, useState, type KeyboardEvent } from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { rowsOf, useConsole, type ConsoleStatus, type Hole } from "../api/console.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths, useRoutePath, useSearchParam } from "../navigation/router.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Icon } from "../ui/Icons.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { Clock, dayHeading, Time, useNow } from "../ui/Time.tsx";
import { SavedLogs, type RunSummary } from "../units/RunLogsSheet.tsx";
import { describeRun, linkedRunOf, type RunDescription, type RunLink } from "../units/runs.ts";
import { isActive } from "../units/UnitState.tsx";
import { ConsoleLineRow, HoleRow, RunMarkRow } from "./ConsoleLine.tsx";
import { useLogSearch, useLogViewport, type LogSearch } from "./LogFind.tsx";
import { LogTools } from "./LogTools.tsx";
import {
  interactive,
  LogArea,
  LogToggles,
  useConsolePin,
  useLogLook,
  ViewToggle,
} from "./LogView.tsx";
import { repliesTo } from "./replies.ts";
import { withRunMarks } from "./runMarks.ts";

type Line = Schemas["ConsoleLine"];

interface PastRun {
  readonly run: Schemas["UnitRun"];
  readonly view: RunDescription;
}

const PAST_RUNS = 10;

const NO_RUNS: ReadonlyArray<Schemas["UnitRun"]> = [];

const MAX_CRASH_PAGES = 5;

const useRuns = (unit: string) => {
  const reads = useCapability({ action: "power.read", targets: { unit } });
  const query = useInfiniteQuery({ ...unitRunsQuery(unit), enabled: reads.allowed, retry: false });
  const pages = query.data?.pages;
  return {
    runs: reads.allowed && pages !== undefined ? pages.flatMap((page) => page.runs) : NO_RUNS,
    loaded: reads.allowed && query.isSuccess,
    hasMore:
      reads.allowed &&
      query.hasNextPage &&
      !query.isFetchNextPageError &&
      (pages?.length ?? 0) < MAX_CRASH_PAGES,
    fetchingMore: query.isFetchingNextPage,
    fetchMore: query.fetchNextPage,
  };
};

const describedOf = (runs: ReadonlyArray<Schemas["UnitRun"]>): ReadonlyArray<PastRun> =>
  runs.map((run, index) => ({ run, view: describeRun(run, index > 0) }));

const pastOf = (runs: ReadonlyArray<Schemas["UnitRun"]>): ReadonlyArray<PastRun> =>
  describedOf(runs)
    .filter((past) => past.run.exitedAt !== null)
    .slice(0, PAST_RUNS);

function RunPicker({
  runs,
  saved,
  onOpen,
}: {
  readonly runs: ReadonlyArray<PastRun>;
  readonly saved: string | undefined;
  readonly onOpen: (past: PastRun) => void;
}) {
  const now = useNow();
  if (!runs.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0 gap-1 px-1.5 @xs/log:gap-2 @xs/log:px-2 pointer-coarse:h-10"
          />
        }
      >
        <Icon name="history" className="hidden @xs/log:block" />
        Past runs
        <ChevronDown className="opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto max-w-72 min-w-56">
        <DropdownMenuGroup aria-label="Past runs">
          {runs.map((past) => (
            <DropdownMenuItem
              key={past.run.id}
              className="gap-2 pointer-coarse:min-h-11"
              aria-current={past.run.id === saved ? "true" : undefined}
              disabled={!past.run.hasLogs}
              onClick={() => onOpen(past)}
            >
              <StatusDot tone={past.view.tone === "danger" ? "danger" : "idle"} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{past.view.label}</span>
                <span className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
                  <span>{dayHeading(past.run.startedAt, now)?.label}</span>
                  <Clock at={past.run.startedAt} precision="seconds" />
                  {past.run.hasLogs ? null : <span>No saved logs</span>}
                </span>
              </span>
              {past.run.id === saved ? <Check /> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface StatusView {
  readonly tone: DotTone;
  readonly label: string;
}

type StatusOf = { readonly [S in ConsoleStatus as S["kind"]]: S };

const CLOSED: Readonly<Record<"expired" | "forbidden", string>> = {
  expired: "Session expired. Sign in again.",
  forbidden: "You no longer have access to this console.",
};

const STATUSES: { readonly [K in keyof StatusOf]: (status: StatusOf[K]) => StatusView | null } = {
  connecting: () => ({ tone: "busy", label: "Connecting" }),
  live: () => null,
  retrying: (status) => ({ tone: "warn", label: `Reconnecting (attempt ${status.attempt})` }),
  closed: (status) => ({ tone: "danger", label: CLOSED[status.reason] }),
};

const statusAs = <K extends keyof StatusOf>(kind: K, status: StatusOf[K]) => STATUSES[kind](status);

function Output({
  compact = false,
  search,
  lines,
  holes,
  connecting,
  follow,
  onFollow,
  lastRun,
  runs,
  wrap,
  stamps,
}: {
  readonly compact?: boolean;
  readonly search?: LogSearch;
  readonly lines: ReadonlyArray<Line>;
  readonly holes: ReadonlyArray<Hole>;
  readonly runs: ReadonlyArray<Schemas["UnitRun"]>;
  readonly wrap: boolean;
  readonly stamps: boolean;
  readonly connecting: boolean;
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
  readonly lastRun: { readonly latest: boolean; readonly onOpen: () => void } | null;
}) {
  const { viewportRef, onScroll, searching } = useLogViewport(follow, onFollow, search);
  return (
    <LogArea
      compact={compact}
      wrap={wrap}
      label="Console output"
      viewportRef={viewportRef}
      onScroll={onScroll}
      onLatest={
        searching || follow || lines.length + holes.length === 0 ? null : () => onFollow(true)
      }
      className={compact ? "h-44 bg-background/50 sm:h-60" : "flex-1 bg-background"}
    >
      {lines.length + holes.length === 0 && !connecting ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-muted-foreground">No output yet</p>
          {lastRun === null ? null : (
            <Button size="xs" variant="outline" className="font-sans" onClick={lastRun.onOpen}>
              <Icon name="history" />
              {lastRun.latest ? "View last run logs" : "View latest saved logs"}
            </Button>
          )}
        </div>
      ) : null}
      {withRunMarks(rowsOf(lines, holes), runs).map((row) =>
        row.kind === "line" ? (
          <ConsoleLineRow
            key={row.line.seq}
            line={row.line}
            matches={search?.byLine.get(row.line.seq)}
            current={search?.current?.seq === row.line.seq ? search.current.from : undefined}
            wrap={wrap}
            stamps={stamps}
          />
        ) : row.kind === "hole" ? (
          <HoleRow key={`hole-${row.hole.from}`} hole={row.hole} />
        ) : (
          <RunMarkRow key={`${row.mark.kind}-${row.mark.run.id}`} mark={row.mark} />
        ),
      )}
    </LogArea>
  );
}

const RECALL_STEPS = new Map([
  ["ArrowUp", -1],
  ["ArrowDown", 1],
]);

const recallFrom = (sent: ReadonlyArray<string>, recall: number | null, step: number) => {
  if (recall === null && step > 0) return null;
  const next = Math.min(Math.max((recall ?? sent.length) + step, 0), sent.length);
  return { recall: next === sent.length ? null : next, command: sent[next] ?? "" };
};

const blockOf = (write: Capability, live: boolean, running: boolean) => {
  if (!write.allowed) return write.reason;
  if (!running) return "Start the server to send commands.";
  return live ? null : "Console is not connected.";
};

const placeholderOf = (write: Capability, running: boolean) => {
  if (!write.allowed) return "Read-only console";
  return running ? "Type a command" : "Server is stopped";
};

function CommandBar({
  unit,
  live,
  running,
  send,
  onSent,
}: {
  readonly unit: string;
  readonly live: boolean;
  readonly running: boolean;
  readonly send: (line: string) => boolean;
  readonly onSent: () => void;
}) {
  const helpId = useId();
  const write = useCapability({ action: "console.write", targets: { unit } });
  const [command, setCommand] = useState("");
  const [sent, setSent] = useState<ReadonlyArray<string>>([]);
  const [recall, setRecall] = useState<number | null>(null);
  const block = blockOf(write, live, running);
  const disabled = block !== null;
  const browse = (event: KeyboardEvent<HTMLInputElement>) => {
    const step = RECALL_STEPS.get(event.key);
    if (step === undefined) return;
    event.preventDefault();
    const at = recallFrom(sent, recall, step);
    if (at === null) return;
    setRecall(at.recall);
    setCommand(at.command);
  };
  return (
    <form
      className="flex flex-col gap-1.5 border-t border-border p-2"
      onSubmit={(event) => {
        event.preventDefault();
        const line = command.trim();
        if (disabled || line === "" || !send(line)) return;
        onSent();
        setSent([...sent.slice(-49), line]);
        setRecall(null);
        setCommand("");
      }}
    >
      <InputGroup className="h-9 font-mono pointer-coarse:h-12">
        <InputGroupAddon aria-hidden className="font-mono">
          &gt;
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Command"
          aria-describedby={block === null ? undefined : helpId}
          className="font-mono"
          placeholder={placeholderOf(write, running)}
          value={command}
          disabled={disabled}
          onKeyDown={browse}
          onChange={(event) => setCommand(event.target.value.replaceAll(/[\r\n]/gu, ""))}
        />
        <InputGroupAddon align="inline-end" className="pointer-coarse:py-0">
          <Button
            type="submit"
            variant="ghost"
            size="xs"
            className="font-sans text-muted-foreground pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:px-3"
            disabled={disabled || command.trim() === ""}
          >
            Send
            <CornerDownLeft />
          </Button>
        </InputGroupAddon>
      </InputGroup>
      {block === null ? null : (
        <p id={helpId} className="px-1 text-xs text-muted-foreground">
          {block}
        </p>
      )}
    </form>
  );
}

function Announcements({
  lines,
  asked,
  status,
}: {
  readonly lines: ReadonlyArray<Line>;
  readonly asked: number | null;
  readonly status: ConsoleStatus;
}) {
  const [dropped, setDropped] = useState(false);
  if (status.kind === "retrying" && !dropped) setDropped(true);
  const connection =
    status.kind === "retrying"
      ? "Console reconnecting"
      : status.kind === "closed"
        ? CLOSED[status.reason]
        : dropped && status.kind === "live"
          ? "Console reconnected"
          : "";
  return (
    <>
      <div role="status" className="sr-only">
        {connection}
      </div>
      <div aria-live="polite" className="sr-only">
        {repliesTo(lines, asked).map((reply) => (
          <p key={reply.seq}>{reply.text}</p>
        ))}
      </div>
    </>
  );
}

const viewOf = (status: ConsoleStatus, running: boolean): StatusView => {
  switch (status.kind) {
    case "connecting":
      return { tone: "busy", label: "Connecting" };
    case "retrying":
      return { tone: "warn", label: "Retrying" };
    case "closed":
      return { tone: "danger", label: "Offline" };
    case "live":
      return running ? { tone: "ok", label: "Live" } : { tone: "idle", label: "Latest" };
  }
};

interface Opened {
  readonly run: RunSummary;
  readonly view: RunDescription;
}

const useRunLogs = (history: ReturnType<typeof useRuns>) => {
  const { runs, loaded, hasMore, fetchingMore, fetchMore } = history;
  const path = useRoutePath();
  const link: RunLink = { run: useSearchParam("run"), crashed: useSearchParam("crashed") };
  const linked = linkedRunOf(runs, link);
  const searchingOlder =
    link.run === null && link.crashed !== null && linked === undefined && loaded && hasMore;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- page through older runs to resolve Activity links by crash time.
  useEffect(() => {
    if (searchingOlder && !fetchingMore) void fetchMore();
  }, [searchingOlder, fetchingMore, fetchMore]);
  const found = describedOf(runs).find((each) => each.run.id === linked?.id);
  // Runs outside the latest page still have a direct log endpoint.
  const opened: Opened | null =
    found ??
    (link.run === null
      ? null
      : {
          run: { id: link.run },
          view: { label: "Past run", detail: null, tone: "neutral" },
        });
  return {
    past: pastOf(runs),
    opened,
    open: (target: PastRun) =>
      navigate(`${path}?run=${encodeURIComponent(target.run.id)}`, { replace: true }),
    close: () => navigate(path, { replace: true }),
    missing: link.crashed !== null && opened === null && loaded && !searchingOlder,
  };
};

function RunDetail({ opened }: { readonly opened: Opened }) {
  const { run, view } = opened;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2 text-xs text-muted-foreground">
      <Badge tone={view.tone}>{view.label}</Badge>
      {view.detail}
      {run.startedAt === undefined ? null : (
        <span>
          Started <Time at={run.startedAt} />
        </span>
      )}
      {run.exitedAt == null ? null : (
        <span>
          Ended <Time at={run.exitedAt} />
        </span>
      )}
    </div>
  );
}

interface Cleared {
  readonly stream: number;
  readonly seq: number;
}

export const afterCleared = <T,>(
  items: ReadonlyArray<T>,
  last: (item: T) => number,
  stream: number,
  cleared: Cleared | null,
) =>
  cleared === null || cleared.stream !== stream
    ? items
    : items.filter((item) => last(item) > cleared.seq);

function PinToggle({ unit }: { readonly unit: Schemas["Unit"] }) {
  const [pinned, toggle] = useConsolePin(unit);
  return (
    <ViewToggle
      pressed={pinned}
      label={pinned ? "Unpin from overview" : "Pin to overview"}
      onToggle={toggle}
    >
      <Pin className={pinned ? "text-warning-foreground" : undefined} />
    </ViewToggle>
  );
}

/** Mount only when console.read is granted. The full tab owns past runs and scrollback. */
export function ConsolePreview({
  org,
  unit,
}: {
  readonly org: string;
  readonly unit: Schemas["Unit"];
}) {
  const { lines, holes, status, notice, send } = useConsole(unit.id);
  const [follow, setFollow] = useState(true);
  const [asked, setAsked] = useState<number | null>(null);
  const look = useLogLook();
  const canType = interactive(unit);
  const view = statusAs(status.kind, status);
  const recent = lines.length > 100 ? lines.slice(-100) : lines;
  const from = recent === lines ? undefined : recent[0]?.seq;
  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-1 border-b py-1.5 pr-2 pl-3">
        <h2 className="flex items-center gap-2 text-sm font-medium">
          <SquareTerminal className="size-4 text-muted-foreground" />
          {canType ? "Console" : "Logs"}
        </h2>
        <div className="flex items-center gap-1">
          <LogToggles look={look} />
          <PinToggle unit={unit} />
          <Link
            to={paths.server(org, unit.id, "console")}
            className="grid size-7 place-items-center rounded-lg focus-ring hover:bg-muted"
            aria-label={canType ? "Open full console" : "Open full logs"}
          >
            <Maximize2 className="size-4" />
          </Link>
        </div>
      </div>
      {view === null && notice === null ? null : (
        <div
          role="status"
          className="flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground"
        >
          {view === null ? null : (
            <>
              <StatusDot tone={view.tone} />
              {view.label}
            </>
          )}
          {notice}
        </div>
      )}
      <Output
        compact
        lines={recent}
        holes={from === undefined ? holes : holes.filter((hole) => hole.to >= from)}
        runs={NO_RUNS}
        connecting={status.kind === "connecting"}
        follow={follow}
        onFollow={setFollow}
        wrap={look.wrap}
        stamps={look.stamps}
        lastRun={null}
      />
      {canType ? (
        <CommandBar
          unit={unit.id}
          live={status.kind === "live"}
          running={isActive(unit.observedState)}
          send={send}
          onSent={() => setAsked(lines.at(-1)?.seq ?? -1)}
        />
      ) : null}
      <Announcements lines={lines} asked={asked} status={status} />
    </Card>
  );
}

const consoleNotice = (status: ConsoleStatus, notice: string | null, missing: boolean) => {
  if (status.kind === "closed") return CLOSED[status.reason];
  if (notice !== null) return notice;
  return missing ? "No saved logs found for that crash." : null;
};

export function ConsoleTab({ unit }: { readonly unit: Schemas["Unit"] }) {
  const { lines, holes, stream, status, notice, send } = useConsole(unit.id);
  const [follow, setFollow] = useState(true);
  const [cleared, setCleared] = useState<Cleared | null>(null);
  const [asked, setAsked] = useState<number | null>(null);
  const running = isActive(unit.observedState);
  const shown = afterCleared(lines, (line) => line.seq, stream, cleared);
  const shownHoles = afterCleared(holes, (hole) => hole.to, stream, cleared);
  const connecting = status.kind === "connecting";
  const history = useRuns(unit.id);
  const logs = useRunLogs(history);
  const offered = running ? undefined : logs.past.find((each) => each.run.hasLogs);
  const look = useLogLook();
  const search = useLogSearch(logs.opened === null ? shown : []);
  const [pinned, togglePin] = useConsolePin(unit);
  const view = viewOf(status, running);
  const picker = <RunPicker runs={logs.past} saved={logs.opened?.run.id} onOpen={logs.open} />;
  const message = consoleNotice(status, notice, logs.missing);
  const followLive = () => {
    search.change(null);
    setFollow(true);
    logs.close();
  };
  return (
    // Use part of Page’s tab gap and bottom padding for the log, retaining a small gutter.
    <Card className="-mt-2 -mb-7 h-0 min-h-72 grow overflow-hidden">
      {logs.opened !== null ? (
        <SavedLogs
          key={logs.opened.run.id}
          unit={unit.id}
          run={logs.opened.run.id}
          detail={<RunDetail opened={logs.opened} />}
        >
          <Button size="sm" variant="outline" className="pointer-coarse:h-10" onClick={followLive}>
            <Icon name="chevronLeft" /> {running ? "Live" : "Latest"}
          </Button>
          {picker}
        </SavedLogs>
      ) : (
        <>
          <LogTools
            look={look}
            lines={shown}
            search={search}
            live={{
              follow,
              onFollow: setFollow,
              pinned,
              togglePin,
              onClear: () => {
                const last = lines.at(-1)?.seq ?? holes.at(-1)?.to;
                setCleared(last === undefined ? null : { stream, seq: last });
                search.change(null);
                setFollow(true);
              },
            }}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 pl-1 text-xs font-medium @xs/log:pr-2 @xs/log:text-sm">
              <StatusDot tone={view.tone} /> <span className="truncate">{view.label}</span>
            </span>
            {picker}
          </LogTools>
          {message === null ? null : (
            <p role="status" className="px-3 py-1 text-xs wrap-anywhere text-warning-foreground">
              {message}
            </p>
          )}
          <Output
            key={stream}
            search={search}
            lines={shown}
            holes={shownHoles}
            connecting={connecting}
            follow={follow}
            onFollow={setFollow}
            runs={history.runs}
            wrap={look.wrap}
            stamps={look.stamps}
            lastRun={
              offered === undefined
                ? null
                : { latest: offered === logs.past[0], onOpen: () => logs.open(offered) }
            }
          />
          <Announcements lines={lines} asked={asked} status={status} />
        </>
      )}
      {interactive(unit) ? (
        <div hidden={logs.opened !== null} className="shrink-0">
          <CommandBar
            unit={unit.id}
            live={status.kind === "live"}
            running={running}
            send={send}
            onSent={() => setAsked(lines.at(-1)?.seq ?? -1)}
          />
        </div>
      ) : null}
    </Card>
  );
}
