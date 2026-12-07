import { useInfiniteQuery } from "@tanstack/react-query";
import { ChevronDown, CornerDownLeft } from "lucide-react";
import {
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
import { Button } from "../ui/Button.tsx";
import { Card } from "../ui/Card.tsx";
import { Icon } from "../ui/Icons.tsx";
import { Badge } from "../ui/reui/badge.tsx";
import { ScrollArea } from "../ui/ScrollArea.tsx";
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
import { RunLogsSheet } from "../units/RunLogsSheet.tsx";
import { describeRun, type RunDescription } from "../units/runs.ts";
import { isActive } from "../units/UnitState.tsx";
import { ConsoleLineRow, HoleRow } from "./ConsoleLine.tsx";
import { repliesTo } from "./replies.ts";

type Line = Schemas["ConsoleLine"];

interface PastRun {
  readonly run: Schemas["UnitRun"];
  readonly view: RunDescription;
}

const PAST_RUNS = 10;

const usePastRuns = (unit: string): ReadonlyArray<PastRun> => {
  const reads = useCapability({ action: "power.read", targets: { unit } });
  const runs = useInfiniteQuery({ ...unitRunsQuery(unit), enabled: reads.allowed, retry: false });
  if (!reads.allowed) return [];
  // oxlint-disable-next-line alloco/no-empty-query-fallback -- past runs only add context to the console; omit them when unreadable.
  return (runs.data?.pages[0]?.runs ?? [])
    .map((run, index) => ({ run, view: describeRun(run, index > 0) }))
    .filter((past) => past.run.exitedAt !== null)
    .slice(0, PAST_RUNS);
};

function PastRunsMenu({
  runs,
  onOpen,
}: {
  readonly runs: ReadonlyArray<PastRun>;
  readonly onOpen: (past: PastRun) => void;
}) {
  const now = useNow();
  if (runs.length === 0) return null;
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

const STATUSES: { readonly [K in keyof StatusOf]: (status: StatusOf[K]) => StatusView } = {
  connecting: () => ({ tone: "busy", label: "Connecting" }),
  live: () => ({ tone: "ok", label: "Live" }),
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

const NEAR_BOTTOM_PX = 24;

function Output({
  lines,
  holes,
  connecting,
  follow,
  onFollow,
  lastRun,
}: {
  readonly lines: ReadonlyArray<Line>;
  readonly holes: ReadonlyArray<Hole>;
  readonly connecting: boolean;
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
  readonly lastRun: { readonly latest: boolean; readonly onOpen: () => void } | null;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedAt = useRef<number | null>(null);
  // Pin the log viewport (not the page) to the bottom and record scrollTop so delayed scroll events after new lines do not disable auto-follow.
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- keeps the console viewport pinned to the latest line while following.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (!follow || box === null || lines.length + holes.length === 0) return;
    box.scrollTop = box.scrollHeight;
    pinnedAt.current = box.scrollTop;
  }, [lines, holes, follow]);
  return (
    <ScrollArea
      viewportRef={viewportRef}
      role="log"
      aria-live="off"
      aria-label="Console output"
      tabIndex={0}
      onScroll={(event) => {
        const box = event.currentTarget;
        if (follow && box.scrollTop === pinnedAt.current) return;
        const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX;
        if (atBottom !== follow) onFollow(atBottom);
      }}
      className="h-console bg-background"
      viewportClassName="px-4 py-3 font-mono text-xs leading-relaxed outline-none"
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
      {rowsOf(lines, holes).map((row) =>
        row.kind === "line" ? (
          <ConsoleLineRow key={row.line.seq} line={row.line} />
        ) : (
          <HoleRow key={`hole-${row.hole.from}`} hole={row.hole} />
        ),
      )}
    </ScrollArea>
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
  return running ? "Type a command and press Enter" : "Server is stopped";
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
  follow,
  onFollow,
  onClear,
  children,
}: {
  readonly view: StatusView;
  readonly notice: string | null;
  readonly follow: boolean;
  readonly onFollow: (follow: boolean) => void;
  readonly onClear: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-border py-2.5 pr-2 pl-4">
      <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <h2 className="font-medium">Console</h2>
        <Badge variant={BADGE[view.tone]} className="gap-1">
          <StatusDot tone={view.tone} className="size-1.5" />
          {view.label}
        </Badge>
        {notice === null ? null : <span className="text-xs text-warning-foreground">{notice}</span>}
      </span>
      <span className="flex items-center gap-1">
        {children}
        <Button size="sm" variant="ghost" aria-pressed={follow} onClick={() => onFollow(!follow)}>
          <Icon name="arrowDown" />
          {follow ? "Following" : "Follow"}
        </Button>
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear view
        </Button>
      </span>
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
      run={opened.past.run}
      view={opened.past.view}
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

const viewOf = (status: ConsoleStatus, running: boolean): StatusView =>
  status.kind === "live" && !running
    ? { tone: "idle", label: "Connected (server stopped)" }
    : statusAs(status.kind, status);

type Opened = { readonly past: PastRun; readonly open: boolean } | null;

const useRunLogs = (unit: string, quiet: boolean) => {
  const past = usePastRuns(unit);
  const [opened, setOpened] = useState<Opened>(null);
  const offered = quiet ? past.find((each) => each.run.hasLogs) : undefined;
  return {
    past,
    opened,
    open: (run: PastRun) => setOpened({ past: run, open: true }),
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

export function ConsoleTab({ unit }: { readonly unit: Schemas["Unit"] }) {
  const { lines, holes, stream, status, notice, send } = useConsole(unit.id);
  const [follow, setFollow] = useState(true);
  const [cleared, setCleared] = useState<Cleared | null>(null);
  const [asked, setAsked] = useState<number | null>(null);
  const running = isActive(unit.observedState);
  const shown = afterCleared(lines, (line) => line.seq, stream, cleared);
  const shownHoles = afterCleared(holes, (hole) => hole.to, stream, cleared);
  const connecting = status.kind === "connecting";
  const logs = useRunLogs(unit.id, !running && shown.length === 0 && !connecting);
  const offered = logs.offered;
  return (
    <Card className="overflow-hidden">
      <Header
        view={viewOf(status, running)}
        notice={notice}
        follow={follow}
        onFollow={setFollow}
        onClear={() => {
          const last = lines.at(-1)?.seq ?? holes.at(-1)?.to;
          setCleared(last === undefined ? null : { stream, seq: last });
        }}
      >
        <PastRunsMenu runs={logs.past} onOpen={logs.open} />
      </Header>
      <Output
        lines={shown}
        holes={shownHoles}
        connecting={connecting}
        follow={follow}
        onFollow={setFollow}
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
