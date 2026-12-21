import { Permissions } from "@alloco/contract/pure";
import { Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, Lock, Minus } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import {
  brought,
  countIn,
  GROUP_IDS,
  type GroupId,
  inView,
  type Line,
  linesOf,
  type Permission,
  type PermissionLine,
  settled,
  stateOf,
  ticked,
  type TickState,
  unticked,
} from "./outline.ts";

const ICONS: Readonly<Record<GroupId, IconName>> = {
  console: "terminal",
  power: "power",
  files: "file",
  backups: "disk",
  settings: "sliders",
  servers: "server",
  network: "globe",
  access: "users",
  node: "cpu",
};

const keyOf = (line: Line) => (line.kind === "group" ? `group:${line.id}` : line.id);

/** The panel's checkbox, drawn only: the row it sits in is what gets ticked. */
function Tick({ state, locked = false }: { readonly state: TickState; readonly locked?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-sm border border-input transition-colors dark:bg-input/30",
        state !== "off" && "border-primary bg-primary text-primary-foreground dark:bg-primary",
        locked && "opacity-50",
      )}
    >
      {state === "on" ? <Check className="size-3.5" /> : null}
      {state === "some" ? <Minus className="size-3.5" /> : null}
    </span>
  );
}

/** Read-only: held or not. */
function Mark({ held }: { readonly held: boolean }) {
  return held ? (
    <Check aria-hidden className="size-3.5 text-success" />
  ) : (
    <Minus aria-hidden className="size-3 text-muted-foreground/40" />
  );
}

/** A cell one level wide and one line tall: what a row leads with. */
function Lead({ children }: { readonly children?: ReactNode }) {
  return (
    <span className="flex h-8 w-6 shrink-0 items-center justify-center max-md:h-11">
      {children}
    </span>
  );
}

const RAIL = "absolute border-foreground/20";

/** The connectors left of a row: a line on for each ancestor with more below, then the elbow in. */
function Rails({ line }: { readonly line: PermissionLine }) {
  return (
    <>
      {line.trail.map((on, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a column per ancestor, never reordered.
        <span key={index} aria-hidden className="relative w-6 shrink-0 self-stretch">
          {on ? <i className={cn(RAIL, "inset-y-0 left-1/2 border-l")} /> : null}
        </span>
      ))}
      <span aria-hidden className="relative w-6 shrink-0 self-stretch">
        {line.last ? (
          <i
            className={cn(
              RAIL,
              "top-0 left-1/2 h-4 w-1/2 rounded-bl-md border-b border-l max-md:h-5.5",
            )}
          />
        ) : (
          <>
            <i className={cn(RAIL, "inset-y-0 left-1/2 border-l")} />
            <i className={cn(RAIL, "top-4 left-1/2 w-1/2 border-t max-md:top-5.5")} />
          </>
        )}
      </span>
    </>
  );
}

const TEXT = "min-w-0 py-1.5 text-sm leading-5 max-md:py-3";

interface Props {
  readonly label: string;
  /** What is ticked: each permission with all it includes. A floor permission alone sees the place. */
  readonly held: ReadonlySet<Permission>;
  /**
   * The place is held through something the outline does not list, such as a role this person
   * cannot read: the floor comes with it.
   */
  readonly elsewhere?: boolean;
  /** Left out, the outline only reports what `held` holds. */
  readonly onChange?: ((held: ReadonlySet<Permission>) => void) | undefined;
  readonly groups?: ReadonlyArray<GroupId>;
  /** Whether a permission is worth listing here at all: one held is always listed. */
  readonly listed?: (id: Permission) => boolean;
  /** Why a permission may not be ticked here, or `null`. One held can still be cleared. */
  readonly blocked?: (id: Permission) => string | null;
  /** Granted on a server: each permission reads as what it does there. */
  readonly onServer?: boolean;
  readonly className?: string;
}

const ALWAYS = () => true;
const NEVER = () => null;

/**
 * Permissions as an outline: groups that fold, a permission ticking all it includes, what everyone
 * with access holds shown locked, and what may not be handed out shown off with the reason. It
 * knows nothing of where its choice goes: a token's grant, a role, or someone's account.
 */
export function PermissionOutline({
  label,
  held: given,
  elsewhere = false,
  onChange,
  groups = GROUP_IDS,
  listed: worth = ALWAYS,
  blocked = NEVER,
  onServer,
  className,
}: Props) {
  const held = settled(given, elsewhere);
  const listed = (id: Permission) => given.has(id) || worth(id);
  const [open, setOpen] = useState<ReadonlySet<GroupId>>(
    () =>
      new Set(
        groups.filter((group) => {
          const count = countIn(group, held, listed, "", elsewhere);
          return onChange === undefined ? count.held > 0 : stateOf(count) === "some";
        }),
      ),
  );
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const lines = linesOf(groups, listed, (group) => open.has(group), query, onServer);
  const shown = groups.filter((group) => inView(group, listed, "").length > 0);
  const unfolded = shown.every((group) => open.has(group));
  const stop = lines.find((line) => keyOf(line) === active) ?? lines[0];

  const fold = (group: GroupId) => {
    const next = new Set(open);
    if (!next.delete(group)) next.add(group);
    setOpen(next);
  };
  const may = (id: Permission) =>
    !brought(held, id, elsewhere) && (held.has(id) || blocked(id) === null);
  const countOf = (group: GroupId) => countIn(group, held, listed, query, elsewhere);
  const toggle = (id: Permission) => {
    if (onChange === undefined || !may(id)) return;
    onChange(held.has(id) ? unticked(held, id, elsewhere) : ticked(held, id, elsewhere));
  };
  // Under a filter, a group's box reaches the rows on show and nothing else.
  const setGroup = (group: GroupId, on: boolean) => {
    if (onChange === undefined) return;
    const ids = inView(group, listed, query).filter(may);
    onChange(
      ids.reduce(
        (sum, id) => (on ? ticked(sum, id, elsewhere) : unticked(sum, id, elsewhere)),
        held,
      ),
    );
  };
  const tick = (line: Line) => {
    if (line.kind === "permission") toggle(line.id);
    else setGroup(line.id, stateOf(countOf(line.id)) !== "on");
  };
  const focus = (line: Line | undefined) => {
    if (line === undefined) return;
    setActive(keyOf(line));
    root.current?.querySelector<HTMLElement>(`[data-row="${keyOf(line)}"]`)?.focus();
  };
  // A key acts on the row that holds focus, whatever inside it was clicked last.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target.closest("[data-row]") : null;
    const focused = lines.find((each) => keyOf(each) === target?.getAttribute("data-row"));
    const line = focused ?? stop;
    if (line === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    const at = lines.indexOf(line);
    const moves: Readonly<Record<string, () => void>> = {
      ArrowDown: () => focus(lines[at + 1]),
      ArrowUp: () => focus(lines[at - 1]),
      Home: () => focus(lines[0]),
      End: () => focus(lines.at(-1)),
      ArrowRight: () => {
        if (line.kind === "group" && !line.open) fold(line.id);
        else if (line.kind === "group") focus(lines[at + 1]);
      },
      ArrowLeft: () => {
        if (line.kind === "group" && line.open) fold(line.id);
        else focus(lines.slice(0, at).findLast((each) => each.depth < line.depth));
      },
      " ": () => tick(line),
      Enter: () => (line.kind === "group" ? fold(line.id) : tick(line)),
    };
    const move = moves[event.key];
    if (move === undefined) return;
    event.preventDefault();
    move();
  };

  const count = shown.reduce(
    (sum, group) => {
      const each = countIn(group, held, listed, "", elsewhere);
      return { held: sum.held + each.held, total: sum.total + each.total };
    },
    { held: 0, total: 0 },
  );
  return (
    <div className={cn("flex min-w-0 flex-col rounded-lg border", className)}>
      {onChange === undefined ? null : (
        <div className="flex items-center gap-2 border-b p-2">
          <QuickFilter
            label="Filter permissions"
            className="min-w-0 flex-1"
            value={query}
            onChange={setQuery}
          />
          <Tooltip content={unfolded ? "Fold all" : "Unfold all"}>
            <Button
              variant="ghost"
              size="toolbar-icon"
              aria-label={unfolded ? "Fold all" : "Unfold all"}
              onClick={() => setOpen(unfolded ? new Set() : new Set(shown))}
            >
              {unfolded ? <ChevronsDownUp /> : <ChevronsUpDown />}
            </Button>
          </Tooltip>
        </div>
      )}
      {lines.length === 0 ? (
        <NothingListed query={query} />
      ) : (
        <div
          ref={root}
          role="tree"
          aria-label={label}
          aria-multiselectable={onChange === undefined ? undefined : true}
          className="flex flex-col p-1"
          onKeyDown={onKeyDown}
        >
          {lines.map((line) => (
            <Row
              key={keyOf(line)}
              line={line}
              held={held}
              elsewhere={elsewhere}
              count={line.kind === "group" ? countOf(line.id) : undefined}
              blocked={blocked}
              editable={onChange !== undefined}
              focusable={stop !== undefined && keyOf(stop) === keyOf(line)}
              onFocus={() => setActive(keyOf(line))}
              onFold={fold}
              onTick={() => tick(line)}
            />
          ))}
        </div>
      )}
      {onChange === undefined ? null : (
        <p className="border-t px-3 py-2 text-xs text-muted-foreground tabular-nums">
          <span className="text-foreground">{count.held}</span> of {count.total} permissions
        </p>
      )}
    </div>
  );
}

/** What an outline with no row says: nothing to choose, or nothing that matches the filter. */
function NothingListed({ query }: { readonly query: string }) {
  const wanted = query.trim();
  return (
    <p className="px-4 py-6 text-center text-sm text-muted-foreground">
      {wanted === "" ? "Nothing to choose here." : `No permission matches “${wanted}”.`}
    </p>
  );
}

interface RowProps {
  readonly held: ReadonlySet<Permission>;
  readonly elsewhere: boolean;
  /** A group's count, among the rows it shows. */
  readonly count: { readonly held: number; readonly total: number } | undefined;
  readonly blocked: (id: Permission) => string | null;
  readonly editable: boolean;
  readonly focusable: boolean;
  readonly onFocus: () => void;
  readonly onFold: (group: GroupId) => void;
  readonly onTick: () => void;
}

const ROW =
  "flex min-h-8 cursor-pointer items-stretch rounded-md pr-2 focus-ring-inset hover:bg-muted/50 max-md:min-h-11";

function Row({ line, ...props }: RowProps & { readonly line: Line }) {
  return line.kind === "group" ? (
    <GroupRow line={line} {...props} />
  ) : (
    <PermissionRow line={line} {...props} />
  );
}

/** A group: folds open and shut, and ticks or clears all it lists at once. */
function GroupRow({
  line,
  count = { held: 0, total: 0 },
  editable,
  focusable,
  onFocus,
  onFold,
  onTick,
}: RowProps & { readonly line: Extract<Line, { readonly kind: "group" }> }) {
  const state = stateOf(count);
  return (
    <div
      role="treeitem"
      data-row={keyOf(line)}
      aria-level={1}
      aria-expanded={line.open}
      aria-checked={editable ? (state === "some" ? "mixed" : state === "on") : undefined}
      aria-label={`${line.label}, ${count.held} of ${count.total}`}
      tabIndex={focusable ? 0 : -1}
      className={ROW}
      onFocus={onFocus}
      onClick={() => onFold(line.id)}
    >
      <Lead>
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 text-muted-foreground motion-safe:transition-transform",
            line.open && "rotate-90",
          )}
        />
      </Lead>
      {editable ? (
        <Lead>
          <button
            type="button"
            tabIndex={-1}
            aria-hidden
            className="flex size-6 items-center justify-center rounded-md hover:bg-foreground/10 max-md:size-10"
            // Focus stays on the row, so the keys that follow act on the group clicked.
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              event.currentTarget.closest<HTMLElement>("[data-row]")?.focus();
              onTick();
            }}
          >
            <Tick state={state} />
          </button>
        </Lead>
      ) : null}
      <Lead>
        <Icon
          name={ICONS[line.id]}
          className={cn(
            "size-4",
            state === "off" ? "text-muted-foreground/60" : "text-muted-foreground",
          )}
        />
      </Lead>
      <span className={cn(TEXT, "flex-1 truncate pl-1 font-medium")}>{line.label}</span>
      <span
        className={cn(
          "flex shrink-0 items-center text-xs tabular-nums",
          state === "off" ? "text-muted-foreground/70" : "text-muted-foreground",
        )}
      >
        {count.held}/{count.total}
      </span>
    </div>
  );
}

/** A permission: ticked when held, locked with its reason when it cannot be chosen. */
function PermissionRow({
  line,
  held,
  elsewhere,
  blocked,
  editable,
  focusable,
  onFocus,
  onTick,
}: RowProps & { readonly line: Extract<Line, { readonly kind: "permission" }> }) {
  const { entry } = line;
  const comes = brought(held, line.id, elsewhere);
  const on = held.has(line.id) || comes;
  const reason = comes ? null : blocked(line.id);
  const off = !on && reason !== null;
  const tickable = editable && !comes && !off;
  return (
    <div
      role="treeitem"
      data-row={keyOf(line)}
      aria-level={line.depth + 1}
      aria-checked={editable ? on : undefined}
      aria-disabled={editable && !tickable ? true : undefined}
      tabIndex={focusable ? 0 : -1}
      className={cn(ROW, !tickable && "cursor-default")}
      onFocus={onFocus}
      onClick={tickable ? onTick : undefined}
    >
      {editable ? <span aria-hidden className="w-6 shrink-0" /> : null}
      <Rails line={line} />
      <Lead>
        {editable ? <Tick state={on ? "on" : "off"} locked={!tickable} /> : <Mark held={on} />}
      </Lead>
      <PermissionText
        entry={entry}
        on={on}
        comes={comes && editable}
        off={off}
        warned={entry.warns !== null && (editable || on) && !off}
        reason={reason}
      />
    </div>
  );
}

/** Why a row cannot be ticked: the floor that comes with any access, or what the checks said. */
function LockNote({ children }: { readonly children: string }) {
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      <Lock aria-hidden className="size-3 shrink-0" />
      {children}
    </span>
  );
}

/** A permission's label, with its warning where it may be given and why it cannot be. */
function PermissionText({
  entry,
  on,
  comes,
  off,
  warned,
  reason,
}: {
  readonly entry: Permissions.Permission;
  readonly on: boolean;
  /** Held because anything else on the place brings it. */
  readonly comes: boolean;
  readonly off: boolean;
  readonly warned: boolean;
  readonly reason: string | null;
}) {
  return (
    <span className={cn(TEXT, "flex flex-1 flex-wrap items-baseline gap-x-2 pl-1")}>
      <span className={cn(!on && "text-foreground/70", off && "text-muted-foreground")}>
        {entry.label}
      </span>
      {comes ? <LockNote>Comes with any access here</LockNote> : null}
      {warned ? <span className="text-xs text-warning-foreground">{entry.warns}</span> : null}
      {reason === null ? null : <LockNote>{reason}</LockNote>}
    </span>
  );
}
