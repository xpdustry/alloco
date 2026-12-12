import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronDown, CornerDownLeft, Eraser, Maximize2, Pin, SquareTerminal } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { rowsOf, useConsole, type ConsoleStatus, type Hole } from "../api/console.ts";
import { Link } from "../navigation/Link.tsx";
import { paths, useSearchParam } from "../navigation/router.ts";
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Badge } from "../ui/reui/badge.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { formatRelative, useNow } from "../ui/Time.tsx";
import { RunLogsSheet, type RunSummary } from "../units/RunLogsSheet.tsx";
import { describeRun, linkedRunOf, type RunDescription, type RunLink } from "../units/runs.ts";
import { isActive } from "../units/UnitState.tsx";
import { ConsoleLineRow, HoleRow, RunMarkRow } from "./ConsoleLine.tsx";
import {
  atBottom,
  FollowToggle,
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
    loaded: reads.state !== "checking" && (!reads.allowed || !query.isPending),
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

function PastRunsMenu({
  runs,
  onOpen,
}: {
  readonly runs: ReadonlyArray<PastRun>;
  readonly onOpen: (past: PastRun) => void;
}) {
  const now = useNow();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" variant="ghost" />}>
        <Icon name="history" />
        Past runs
        <ChevronDown className="opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Past run logs</DropdownMenuLabel>
          {runs.map((past) => (
            <DropdownMenuItem
              key={past.run.id}
              disabled={!past.run.hasLogs}
              onClick={() => onOpen(past)}
            >
              <Icon name="terminal" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{past.view.label}</span>
                <span className="text-xs text-muted-foreground">
                  Started {formatRelative(past.run.startedAt, now)}
                  {past.run.hasLogs ? "" : ", no saved logs"}
                </span>
              </span>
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

const BADGE: Readonly<
  Record<
    DotTone,
    "success-light" | "info-light" | "warning-light" | "destructive-light" | "outline"
  >
> = {
  ok: "success-light",
  busy: "info-light",
  warn: "warning-light",
  danger: "destructive-light",
  idle: "outline",
};

const statusAs = <K extends keyof StatusOf>(kind: K, status: StatusOf[K]) => STATUSES[kind](status);

function Output({
  compact = false,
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
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedAt = useRef<number | null>(null);
  const pin = useEffectEvent(() => {
    const box = viewportRef.current;
    if (box === null) return;
    box.scrollTop = box.scrollHeight;
    // Delayed scroll events from moving to the last line must not turn off follow.
    pinnedAt.current = box.scrollTop;
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keep the last line in view when output arrives or rewraps.
  useLayoutEffect(() => {
    if (follow && lines.length + holes.length > 0) pin();
  });
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- rotation or resizing can reflow old output without adding a line.
  useEffect(() => {
    if (!follow) return;
    globalThis.addEventListener("resize", pin);
    return () => globalThis.removeEventListener("resize", pin);
  }, [follow]);
  return (
    <LogArea
      compact={compact}
      wrap={wrap}
      label="Console output"
      viewportRef={viewportRef}
      onScroll={(event) => {
        const box = event.currentTarget;
        if (follow && box.scrollTop === pinnedAt.current) return;
        const bottom = atBottom(box);
        if (bottom !== follow) onFollow(bottom);
      }}
      onLatest={follow || lines.length + holes.length === 0 ? null : () => onFollow(true)}
      className={compact ? "h-44 bg-background/50 sm:h-60" : "h-console bg-background"}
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
          <ConsoleLineRow key={row.line.seq} line={row.line} wrap={wrap} stamps={stamps} />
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
        if (line === "" || !send(line)) return;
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

function Header({
  view,
  notice,
  pastRuns,
  toggles,
  follow,
  onFollow,
  onClear,
}: {
  readonly view: StatusView | null;
  readonly notice: string | null;
  readonly pastRuns: ReactNode;
  readonly toggles: ReactNode;
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
  readonly onClear: () => void;
}) {
  return (
    <div className="flex flex-col border-b border-border sm:min-h-13 sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:py-2 sm:pr-2 sm:pl-4">
      <div className="flex min-h-11 items-center justify-between gap-2 px-3 py-2 sm:min-h-0 sm:px-0 sm:py-0">
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <h2 className="font-medium">Console</h2>
          {view === null ? null : (
            <Badge variant={BADGE[view.tone]} className="gap-1">
              <StatusDot tone={view.tone} className="size-1.5" />
              {view.label}
            </Badge>
          )}
          {notice === null ? null : (
            <span className="text-xs text-warning-foreground">{notice}</span>
          )}
        </span>
        {pastRuns === null ? null : <div className="shrink-0 sm:hidden">{pastRuns}</div>}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/60 px-2 py-1.5 sm:justify-end sm:border-t-0 sm:p-0">
        <div className="flex items-center gap-1">
          {pastRuns === null ? null : (
            <>
              <div className="hidden sm:block">{pastRuns}</div>
              <span aria-hidden className="mx-0.5 hidden h-4 w-px bg-border sm:block" />
            </>
          )}
          {toggles}
        </div>
        <div className="flex items-center gap-1">
          <FollowToggle follow={follow} onFollow={onFollow} />
          <Button size="sm" variant="ghost" onClick={onClear}>
            <Eraser aria-hidden />
            Clear
          </Button>
        </div>
      </div>
    </div>
  );
}

function PastRunSheet({
  unit,
  opened,
  onClose,
}: {
  readonly unit: string;
  readonly opened: Opened;
  readonly onClose: () => void;
}) {
  if (opened === null) return null;
  return (
    <RunLogsSheet
      unit={unit}
      run={opened.run}
      view={opened.view}
      open={opened.open}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    />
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

const viewOf = (status: ConsoleStatus, running: boolean): StatusView | null =>
  status.kind === "live" && !running
    ? { tone: "idle", label: "Connected (server stopped)" }
    : statusAs(status.kind, status);

type Opened = {
  readonly run: RunSummary;
  readonly view: RunDescription;
  readonly open: boolean;
} | null;

const useRunLogs = (history: ReturnType<typeof useRuns>, quiet: boolean) => {
  const { runs, loaded, hasMore, fetchingMore, fetchMore } = history;
  const described = describedOf(runs);
  const past = pastOf(runs);
  const [opened, setOpened] = useState<Opened>(null);
  // An Activity line about a crash links here naming its run: open that run's logs once they load.
  const link: RunLink = { run: useSearchParam("run"), crashed: useSearchParam("crashed") };
  const asked = link.run ?? link.crashed;
  const [followed, setFollowed] = useState<string | null>(null);
  const linked = linkedRunOf(runs, link);
  const found = described.find((each) => each.run.id === linked?.id);
  const searchingOlder =
    asked !== followed && link.crashed !== null && found === undefined && loaded && hasMore;
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- advances TanStack Query pagination to locate an older crashed run named by `?crashed=`.
  useEffect(() => {
    if (searchingOlder && !fetchingMore) void fetchMore();
  }, [searchingOlder, fetchingMore, fetchMore]);
  if (asked !== followed) {
    if (asked === null) {
      setFollowed(null);
      setOpened(null);
    } else if (found !== undefined) {
      setFollowed(asked);
      setOpened({ run: found.run, view: found.view, open: true });
    } else if (loaded && link.run !== null) {
      // Older runs beyond the newest page still resolve directly against the run-logs endpoint.
      setFollowed(asked);
      setOpened({
        run: { id: link.run },
        view: { label: "Past run", detail: null, tone: "neutral" },
        open: true,
      });
    } else if (loaded && !hasMore) {
      setFollowed(asked);
    }
  }
  const offered = quiet ? past.find((each) => each.run.hasLogs) : undefined;
  return {
    past,
    opened,
    open: (target: PastRun) => setOpened({ run: target.run, view: target.view, open: true }),
    close: () => setOpened(opened === null ? null : { ...opened, open: false }),
    offered,
  };
};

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
            aria-label="Open full console"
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
  const logs = useRunLogs(history, !running && shown.length === 0 && !connecting);
  const offered = logs.offered;
  const look = useLogLook();
  return (
    <Card className="overflow-hidden">
      <Header
        view={viewOf(status, running)}
        notice={notice}
        pastRuns={
          logs.past.length === 0 ? null : <PastRunsMenu runs={logs.past} onOpen={logs.open} />
        }
        toggles={
          <>
            <LogToggles look={look} />
            <PinToggle unit={unit} />
          </>
        }
        follow={follow}
        onFollow={setFollow}
        onClear={() => {
          const last = lines.at(-1)?.seq ?? holes.at(-1)?.to;
          setCleared(last === undefined ? null : { stream, seq: last });
        }}
      />
      <Output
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
      <CommandBar
        unit={unit.id}
        live={status.kind === "live"}
        running={running}
        send={send}
        onSent={() => setAsked(lines.at(-1)?.seq ?? -1)}
      />
      <Announcements lines={lines} asked={asked} status={status} />
      <PastRunSheet unit={unit.id} opened={logs.opened} onClose={logs.close} />
    </Card>
  );
}
