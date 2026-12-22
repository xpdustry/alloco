import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownLeft,
  Maximize2,
  Pin,
  SquareTerminal,
} from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type UIEvent,
} from "react";

import { useCapability, type Capability } from "../api/capabilities.ts";
import { recipesQuery, unitRunsQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import {
  HISTORY_LINES,
  HISTORY_TEXT,
  rowsOf,
  useConsole,
  type ConsoleStatus,
  type Hole,
  type Older,
} from "../api/console.ts";
import { Link } from "../navigation/Link.tsx";
import { navigate, paths, useRoutePath, useSearchParam } from "../navigation/router.ts";
import { useShell } from "../navigation/shell.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { Pane, PaneBar } from "../ui/Card.tsx";
import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.tsx";
import { leaveInPlace } from "../ui/leaveInPlace.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/shadcn/dropdown-menu.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/shadcn/input-group.tsx";
import { Input } from "../ui/shadcn/input.tsx";
import { StatusDot } from "../ui/StatusDot.tsx";
import { Clock, dayHeading, Time, useNow } from "../ui/Time.tsx";
import { toast } from "../ui/Toaster.tsx";
import { useKeyboardOpen } from "../ui/viewport.ts";
import { SavedLogs, type RunSummary } from "../units/RunLogsSheet.tsx";
import { describeRun, linkedRunOf, type RunDescription, type RunLink } from "../units/runs.ts";
import { isActive } from "../units/UnitState.tsx";
import {
  chipsForRecipe,
  recallStep,
  recordComposerSent,
  setComposerDraft,
  useComposerState,
  type CommandChip,
} from "./composerState.ts";
import { ConsoleLineRow, HoleRow, RunMarkRow } from "./ConsoleLine.tsx";
import { consoleOf } from "./interactive.ts";
import { useLogSearch, useLogViewport, type LogSearch } from "./LogFind.tsx";
import { LogTools } from "./LogTools.tsx";
import {
  atBottom,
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
            size="toolbar"
            variant="ghost"
            className="shrink-0 gap-1 px-1.5 @xs/log:gap-2 @xs/log:px-2"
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
              className="gap-2"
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

interface OlderLines {
  readonly state: Older;
  readonly load: () => void;
}

/** What lies above the oldest line shown, and the way to it when there is one. */
function OlderRow({
  older,
  shown,
}: {
  readonly older: OlderLines | undefined;
  readonly shown: boolean;
}) {
  if (older === undefined || !shown) return null;
  return (
    // One height whatever it says: the line held in place below it must not move as it changes.
    <div
      role={older.state === "loading" ? "status" : undefined}
      className="mb-1 flex min-h-7 items-center gap-2 font-sans text-muted-foreground select-none pointer-coarse:min-h-11"
    >
      <OlderState older={older} />
    </div>
  );
}

function OlderState({ older }: { readonly older: OlderLines }) {
  if (older.state === "start") return <span>Start of saved output</span>;
  if (older.state === "loading") return <span>Loading older lines…</span>;
  if (older.state === "capped") {
    return (
      <span>
        Showing as much as this tab keeps: {HISTORY_LINES.toLocaleString("en")} lines or{" "}
        {HISTORY_TEXT / 1024 / 1024} MiB of text. Past runs keep the rest.
      </span>
    );
  }
  return (
    <>
      {older.state === "failed" ? <span>Older lines could not be loaded.</span> : null}
      <Button size="xs" variant="ghost" className="-ml-2 font-sans" onClick={older.load}>
        <ArrowUp />
        {older.state === "failed" ? "Retry" : "Load older lines"}
      </Button>
    </>
  );
}

/**
 * Loads older lines as the reader nears the top, and holds the line they were reading in place
 * as those lines arrive above it.
 */
const useOlderLines = (
  { viewportRef, onScroll, searching }: ReturnType<typeof useLogViewport>,
  lines: ReadonlyArray<Line>,
  older: OlderLines | undefined,
  follow: boolean,
) => {
  const first = lines[0]?.seq;
  // Following, a console at its line cap changes its oldest line every frame: nothing to measure.
  const reading = older !== undefined && !(follow && !searching);
  // The oldest line shown: where it sits in the content, and in the viewport as last seen.
  const anchor = useRef<{ seq: number; offset: number; view: number } | null>(null);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- before paint, put the line being read back where it was once older lines land above it.
  useLayoutEffect(() => {
    const box = viewportRef.current;
    if (box === null) return;
    if (!reading) {
      anchor.current = null;
      return;
    }
    const held = anchor.current;
    if (held !== null && first !== undefined && first < held.seq) {
      const row = box.querySelector<HTMLElement>(`[data-seq="${held.seq}"]`);
      if (row !== null) box.scrollTop = row.offsetTop - held.view;
    }
    const row =
      first === undefined ? null : box.querySelector<HTMLElement>(`[data-seq="${first}"]`);
    anchor.current =
      row === null || first === undefined
        ? null
        : { seq: first, offset: row.offsetTop, view: row.offsetTop - box.scrollTop };
    // Only what moves the oldest line: a measure each render would lay out 20,000 rows.
  }, [viewportRef, first, reading]);
  return (event: UIEvent<HTMLDivElement>) => {
    onScroll(event);
    const box = event.currentTarget;
    if (anchor.current !== null) anchor.current.view = anchor.current.offset - box.scrollTop;
    // Only a reader who scrolled up: a short log followed at its end would load on its own. The
    // box, not `follow`, says so: a jump to the top unpins in the same event.
    if (older?.state === "more" && box.scrollTop < box.clientHeight && !atBottom(box)) older.load();
  };
};

/** An empty console: still connecting, or nothing printed yet and maybe a saved run to open. */
function NoOutput({
  connecting,
  lastRun,
}: {
  readonly connecting: boolean;
  readonly lastRun: { readonly latest: boolean; readonly onOpen: () => void } | null;
}) {
  if (connecting) {
    return (
      <p
        role="status"
        className="animate-grace-in font-sans text-muted-foreground opacity-0 motion-reduce:opacity-100"
      >
        Connecting…
      </p>
    );
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-muted-foreground">No output yet</p>
      {lastRun === null ? null : (
        <Button size="xs" variant="outline" className="font-sans" onClick={lastRun.onOpen}>
          <Icon name="history" />
          {lastRun.latest ? "View last run logs" : "View latest saved logs"}
        </Button>
      )}
    </div>
  );
}

const CLOSED: Readonly<Record<"expired" | "forbidden", string>> = {
  expired: "Session expired. Sign in again.",
  forbidden: "You no longer have access to this console.",
};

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
  anchorNone = false,
  older,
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
  readonly anchorNone?: boolean;
  /** Offered in the full tab: scrolling up loads older lines. */
  readonly older?: OlderLines | undefined;
}) {
  const viewport = useLogViewport(follow, onFollow, search, anchorNone);
  const { viewportRef, searching } = viewport;
  const scrolled = useOlderLines(viewport, lines, older, follow);
  return (
    <LogArea
      compact={compact}
      wrap={wrap}
      label="Console output"
      viewportRef={viewportRef}
      onScroll={scrolled}
      onLatest={
        searching || follow || lines.length + holes.length === 0 ? null : () => onFollow(true)
      }
      className={compact ? "h-44 bg-background/50 sm:h-96" : "flex-1 bg-background"}
    >
      {lines.length + holes.length === 0 ? (
        <NoOutput connecting={connecting} lastRun={lastRun} />
      ) : null}
      <OlderRow
        older={
          older && {
            state: older.state,
            // Asked for by hand, they are to be read: following would jump back past them.
            load: () => {
              onFollow(false);
              older.load();
            },
          }
        }
        shown={lines.length > 0}
      />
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

const blockOf = (write: Capability, live: boolean, running: boolean) => {
  if (!write.allowed) return write.reason;
  if (!running) return "Start the server to send commands.";
  return live ? null : "Console is not connected.";
};

const placeholderOf = (write: Capability, running: boolean) => {
  if (!write.allowed) return "Read-only console";
  return running ? "Type a command" : "Server is stopped";
};

const keepFocus = (event: PointerEvent<HTMLElement>) => {
  event.preventDefault();
};

const NO_CHIPS: ReadonlyArray<CommandChip> = [];

function CommandShortcuts({
  chips,
  hasPrevious,
  hasNext,
  stepRecall,
  fillChip,
}: {
  readonly chips: ReadonlyArray<CommandChip>;
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
  readonly stepRecall: (step: number) => void;
  readonly fillChip: (value: string) => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Command shortcuts"
      className="console-shortcuts flex items-center gap-1.5 border-t border-border bg-card px-2.5 py-1"
    >
      <Button
        type="button"
        size="icon-lg"
        variant="ghost"
        className="text-foreground"
        aria-label="Previous command"
        disabled={!hasPrevious}
        onPointerDown={keepFocus}
        onClick={() => stepRecall(-1)}
      >
        <ArrowUp className="size-4" />
      </Button>
      <Button
        type="button"
        size="icon-lg"
        variant="ghost"
        className="text-foreground"
        aria-label="Next command"
        disabled={!hasNext}
        onPointerDown={keepFocus}
        onClick={() => stepRecall(1)}
      >
        <ArrowDown className="size-4" />
      </Button>
      {chips.length > 0 ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {chips.map((chip) => (
            <Button
              key={chip.label}
              type="button"
              variant="secondary"
              className="min-w-0 flex-1 rounded-md px-2 font-mono text-xs"
              onPointerDown={keepFocus}
              onClick={() => fillChip(chip.insert)}
            >
              {chip.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const useCommandHistory = (
  unit: string,
  mobile: boolean,
  inputRef: RefObject<HTMLInputElement | null>,
) => {
  const { draft: command, sent } = useComposerState(unit);
  const [recall, setRecall] = useState<number | null>(null);
  const [stashed, setStashed] = useState("");
  const placeCaret = (length: number) => {
    queueMicrotask(() => {
      const input = inputRef.current;
      if (input !== null && document.activeElement === input) {
        input.setSelectionRange(length, length);
      }
    });
  };

  const stepRecall = (step: number) => {
    const at = recallStep(sent, recall, command, stashed, step);
    if (at === null) return;
    setRecall(at.recall);
    setStashed(at.stashed);
    setComposerDraft(unit, at.command);
    if (mobile) {
      inputRef.current?.focus({ preventScroll: true });
      placeCaret(at.command.length);
    }
  };

  const fillChip = (insert: string) => {
    setRecall(null);
    setStashed("");
    setComposerDraft(unit, insert);
    inputRef.current?.focus({ preventScroll: true });
    placeCaret(insert.length);
  };

  const browse = (event: KeyboardEvent<HTMLInputElement>) => {
    const step = RECALL_STEPS.get(event.key);
    if (step === undefined) return;
    event.preventDefault();
    stepRecall(step);
  };

  const clearRecall = () => {
    setRecall(null);
    setStashed("");
  };
  return { command, sent, recall, fillChip, stepRecall, browse, clearRecall };
};

const useCommand = ({
  unit,
  live,
  running,
  send,
  onSent,
  mobile,
}: {
  readonly unit: string;
  readonly live: boolean;
  readonly running: boolean;
  readonly send: (line: string) => boolean;
  readonly onSent: () => void;
  readonly mobile: boolean;
}) => {
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const write = useCapability({ action: "console.write", targets: { unit } });
  const { command, sent, recall, fillChip, stepRecall, browse, clearRecall } = useCommandHistory(
    unit,
    mobile,
    inputRef,
  );
  const block = blockOf(write, live, running);
  const disabled = block !== null;
  const canSend = !disabled && command.trim() !== "";
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const line = command.trim();
    if (disabled || line === "" || !send(line)) return;
    onSent();
    recordComposerSent(unit, line);
    clearRecall();
    if (mobile) inputRef.current?.focus({ preventScroll: true });
  };

  const handleChange = (value: string) => {
    clearRecall();
    setComposerDraft(unit, value.replaceAll(/[\r\n]/gu, ""));
  };

  const field = {
    ref: inputRef,
    "aria-label": "Command",
    "aria-describedby": block === null ? undefined : helpId,
    placeholder: placeholderOf(write, running),
    value: command,
    disabled,
    autoComplete: "off",
    autoCorrect: "off",
    autoCapitalize: "none",
    spellCheck: false,
    enterKeyHint: "send",
    onKeyDown: browse,
    onChange: (event: ChangeEvent<HTMLInputElement>) => handleChange(event.target.value),
  } as const;
  return { field, disabled, block, helpId, canSend, sent, recall, stepRecall, fillChip, submit };
};

function CommandBar({
  unit,
  live,
  running,
  send,
  onSent,
  mobile = false,
  showAccessory = false,
  chips = NO_CHIPS,
  onFocusChange,
  onInteract,
}: {
  readonly unit: string;
  readonly live: boolean;
  readonly running: boolean;
  readonly send: (line: string) => boolean;
  readonly onSent: () => void;
  readonly mobile?: boolean;
  readonly showAccessory?: boolean;
  readonly chips?: ReadonlyArray<CommandChip>;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onInteract?: () => void;
}) {
  const { field, disabled, block, helpId, canSend, sent, recall, stepRecall, fillChip, submit } =
    useCommand({ unit, live, running, send, onSent, mobile });
  const accessoryVisible = showAccessory && !disabled && (chips.length > 0 || sent.length > 0);

  const help =
    block === null ? null : (
      <p id={helpId} className="px-1 text-xs text-muted-foreground">
        {block}
      </p>
    );
  if (mobile) {
    return (
      <div className="flex flex-col">
        {accessoryVisible ? (
          <CommandShortcuts
            chips={chips}
            hasPrevious={sent.length > 0 && recall !== 0}
            hasNext={recall !== null}
            stepRecall={stepRecall}
            fillChip={fillChip}
          />
        ) : null}
        <form
          className={cn(
            "flex flex-col gap-1.5 bg-background px-2.5 pb-safe-2",
            accessoryVisible ? "pt-1" : "border-t border-border pt-2",
          )}
          onSubmit={submit}
        >
          <div className="flex items-center gap-2">
            <Input
              {...field}
              className="h-11 flex-1 font-mono text-base"
              onFocus={() => {
                onInteract?.();
                onFocusChange?.(true);
              }}
              onBlur={() => onFocusChange?.(false)}
              onClick={() => onInteract?.()}
            />
            <Button
              type="submit"
              variant={canSend ? "brand" : "secondary"}
              size="icon-lg"
              aria-label="Send"
              // oxlint-disable-next-line alloco/panel-button -- as tall as the message field it ends.
              className="size-11"
              disabled={!canSend}
              onPointerDown={keepFocus}
            >
              <ArrowUp className="size-4.5" />
            </Button>
          </div>
          {help}
        </form>
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-1.5 border-t border-border p-2" onSubmit={submit}>
      {/* 48 px on touch, so the 44 px Send button clears the field's border. */}
      <InputGroup className="h-9 font-mono pointer-coarse:h-12">
        <InputGroupAddon aria-hidden className="font-mono">
          &gt;
        </InputGroupAddon>
        <InputGroupInput {...field} className="font-mono" />
        <InputGroupAddon align="inline-end" className="pointer-coarse:py-0">
          <Button
            type="submit"
            variant="ghost"
            size="xs"
            // Send is an xs button inside the field, so it takes a full target's width on touch.
            className="font-sans text-muted-foreground pointer-coarse:min-w-11 pointer-coarse:px-3"
            disabled={!canSend}
          >
            Send
            <CornerDownLeft />
          </Button>
        </InputGroupAddon>
      </InputGroup>
      {help}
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

/**
 * Unpinning takes the console off the overview: it fades out of its place, and the toast says where
 * it still is, its tab, which takes the focus the pin button had. Undo pins it back.
 */
function PinToggle({
  unit,
  pane,
}: {
  readonly unit: Schemas["Unit"];
  readonly pane: RefObject<HTMLDivElement | null>;
}) {
  const [pinned, toggle, setPinned] = useConsolePin(unit);
  const unpin = async () => {
    const [held, at] = [document.activeElement, globalThis.location.pathname];
    await leaveInPlace(pane.current, () => setPinned(false));
    const tab = document.querySelector<HTMLElement>('[data-section-nav] [data-section="console"]');
    const stayed = globalThis.location.pathname === at;
    // Unless the person went on meanwhile, to the tab itself or elsewhere in the page.
    if (!stayed && tab?.getAttribute("aria-current") === "page") return;
    const active = document.activeElement;
    if (stayed && (active === held || active === document.body))
      tab?.focus({ preventScroll: true });
    const { label } = consoleOf(unit);
    toast("info", `${label} unpinned`, `It's still in the ${label} tab.`, {
      label: "Undo",
      onClick: () => setPinned(true),
    });
  };
  return (
    <ViewToggle
      pressed={pinned}
      label={pinned ? "Unpin from overview" : "Pin to overview"}
      onToggle={pinned ? () => void unpin() : toggle}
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
  const canType = consoleOf(unit).canType;
  const message = consoleNotice(status, notice);
  const recent = lines.length > 100 ? lines.slice(-100) : lines;
  const from = recent === lines ? undefined : recent[0]?.seq;
  const pane = useRef<HTMLDivElement>(null);
  return (
    <Pane ref={pane} className="min-w-0 overflow-hidden">
      <PaneBar className="justify-between gap-1">
        <h2 aria-label={consoleOf(unit).label} className="min-w-0 flex-1 text-sm font-medium">
          <Link
            to={paths.server(org, unit.id, "console")}
            aria-label={consoleOf(unit).expand}
            data-compact-control="toolbar"
            className="group flex h-8 items-center gap-2 rounded-md focus-ring-inset hover:text-brand"
          >
            <SquareTerminal aria-hidden className="size-4 text-muted-foreground" />
            {consoleOf(unit).label}
            <Maximize2
              aria-hidden
              className="size-3.5 text-muted-foreground group-hover:text-current"
            />
          </Link>
        </h2>
        <div className="flex toolbar-icons">
          <LogToggles look={look} />
          <PinToggle unit={unit} pane={pane} />
        </div>
      </PaneBar>
      {message === null ? null : (
        <div role="status" className="px-3 py-1 text-xs text-warning-foreground">
          {message}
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
          key={unit.id}
          unit={unit.id}
          live={status.kind === "live"}
          running={isActive(unit.observedState)}
          send={send}
          onSent={() => setAsked(lines.at(-1)?.seq ?? -1)}
        />
      ) : null}
      <Announcements lines={lines} asked={asked} status={status} />
    </Pane>
  );
}

export const consoleNotice = (status: ConsoleStatus, notice: string | null, missing = false) => {
  if (status.kind === "closed") return CLOSED[status.reason];
  if (status.kind === "retrying") return `Reconnecting (attempt ${status.attempt})`;
  if (notice !== null) return notice;
  return missing ? "No saved logs found for that crash." : null;
};

const useConsoleLayout = (unit: Schemas["Unit"], canType: boolean, live: boolean) => {
  const isMobile = useShell() === "phone";
  const [composerFocused, setComposerFocused] = useState(false);
  const activeComposerFocus = isMobile && canType && composerFocused && live;
  // Android's Back can close the keyboard and keep the focus: the shortcuts go until the next tap.
  const keyboard = useKeyboardOpen();
  const [wasOpen, setWasOpen] = useState(keyboard);
  const [dismissed, setDismissed] = useState(false);
  if (wasOpen !== keyboard) {
    setWasOpen(keyboard);
    setDismissed(!keyboard);
  }
  const accessoryVisible = activeComposerFocus && !dismissed;
  const recipes = useQuery({
    ...recipesQuery,
    enabled: isMobile && canType && unit.recipeId !== null,
    retry: false,
  });
  const chips = isMobile && canType ? chipsForRecipe(unit, recipes.data?.recipes) : NO_CHIPS;
  return {
    isMobile,
    setComposerFocused,
    clearDismissed: () => setDismissed(false),
    accessoryVisible,
    chips,
    // The command bar needs the bottom edge, and keeps it while a saved run is open.
    dockless: canType ? "" : undefined,
  };
};

/** Follows the newest line; back on it, the history loaded while reading back goes again. */
const useFollow = (keepTail: () => void) => {
  const [follow, setFollowing] = useState(true);
  const setFollow = (next: boolean) => {
    setFollowing(next);
    if (next) keepTail();
  };
  return [follow, setFollow] as const;
};

/** A cleared console reads on from where it was cleared, never back past it. */
const scrollbackOf = (
  cleared: Cleared | null,
  state: Older,
  load: () => void,
): OlderLines | undefined => (cleared === null ? { state, load } : undefined);

export function ConsoleTab({ unit }: { readonly unit: Schemas["Unit"] }) {
  const { lines, holes, stream, status, notice, send, older, loadOlder, keepTail } = useConsole(
    unit.id,
  );
  const [follow, setFollow] = useFollow(keepTail);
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
  const picker = <RunPicker runs={logs.past} saved={logs.opened?.run.id} onOpen={logs.open} />;
  const message = consoleNotice(status, notice, logs.missing);
  const canType = consoleOf(unit).canType;
  const { isMobile, setComposerFocused, clearDismissed, accessoryVisible, chips, dockless } =
    useConsoleLayout(unit, canType, logs.opened === null);
  const followLive = () => {
    search.change(null);
    setFollow(true);
    logs.close();
  };
  const content = (
    <>
      {logs.opened !== null ? (
        <SavedLogs
          key={logs.opened.run.id}
          unit={unit.id}
          run={logs.opened.run.id}
          detail={<RunDetail opened={logs.opened} />}
        >
          <Button size="toolbar" variant="outline" onClick={followLive}>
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
            anchorNone={isMobile}
            older={scrollbackOf(cleared, older, loadOlder)}
            lastRun={
              offered === undefined
                ? null
                : { latest: offered === logs.past[0], onOpen: () => logs.open(offered) }
            }
          />
          <Announcements lines={lines} asked={asked} status={status} />
        </>
      )}
      {canType ? (
        <div hidden={logs.opened !== null} className="shrink-0 tight:not-focus-within:hidden">
          <CommandBar
            key={unit.id}
            unit={unit.id}
            live={status.kind === "live"}
            running={running}
            send={send}
            onSent={() => setAsked(lines.at(-1)?.seq ?? -1)}
            mobile={isMobile}
            showAccessory={accessoryVisible}
            chips={chips}
            onFocusChange={setComposerFocused}
            onInteract={clearDismissed}
          />
        </div>
      ) : null}
    </>
  );
  if (isMobile) {
    return (
      <div
        data-slot="console-mobile"
        data-dockless={dockless}
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-hidden bg-background console-frame",
          canType && logs.opened !== null && "phone-sheet-bottom",
        )}
      >
        {content}
      </div>
    );
  }
  return (
    // Use part of Page’s bottom padding for the log, retaining a small gutter.
    <Pane className="-mb-7 h-0 min-h-72 grow overflow-hidden">{content}</Pane>
  );
}
