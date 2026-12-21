import { Permissions } from "@alloco/contract/pure";
import { Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, Lock, Minus } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { flipIn } from "../ui/flipIn.ts";
import { Icon, type IconName } from "../ui/Icons.tsx";
import { QuickFilter } from "../ui/QuickFilter.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import {
  beyondOf,
  blockedWith,
  brought,
  countIn,
  droppedFrom,
  GROUP_IDS,
  type GroupId,
  inView,
  isFloor,
  type Line,
  linesOf,
  type Permission,
  type PermissionLine,
  type Picked,
  pickedOn,
  quoted,
  settled,
  stateOf,
  tallyOf,
  type TickState,
} from "./outline.ts";

/** Each group's glyph. */
const GROUP_ICONS: Readonly<Record<GroupId, IconName>> = {
  console: "terminal",
  power: "power",
  files: "file",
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

/** Read-only: held or not, and quieter where it comes with any access. */
function Mark({ held, comes }: { readonly held: boolean; readonly comes: boolean }) {
  return held ? (
    <Check
      aria-hidden
      className={cn("size-3.5", comes ? "text-muted-foreground/60" : "text-success")}
    />
  ) : (
    <Minus aria-hidden className="size-3 text-muted-foreground/40" />
  );
}

/** A cell one level wide and one line tall: what a row leads with. */
function Lead({ children }: { readonly children?: ReactNode }) {
  return (
    <span className="flex h-8 w-6 shrink-0 items-center justify-center pointer-coarse:not-in-data-still:h-11">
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
              "top-0 left-1/2 h-4 w-1/2 rounded-bl-md border-b border-l pointer-coarse:not-in-data-still:h-5.5",
            )}
          />
        ) : (
          <>
            <i className={cn(RAIL, "inset-y-0 left-1/2 border-l")} />
            <i
              className={cn(
                RAIL,
                "top-4 left-1/2 w-1/2 border-t pointer-coarse:not-in-data-still:top-5.5",
              )}
            />
          </>
        )}
      </span>
    </>
  );
}

const TEXT = "min-w-0 py-1.5 text-sm leading-5 pointer-coarse:not-in-data-still:py-3";

interface Props {
  readonly label: string;
  /** What is ticked: each permission with all it includes. A floor permission alone sees the place. */
  readonly held: ReadonlySet<Permission>;
  /**
   * The place is held through something the outline does not list, such as a role this person
   * cannot read: the floor comes with it.
   */
  readonly elsewhere?: boolean;
  /**
   * Left out, the outline only reports what `held` holds. `along` is what came with a tick
   * unchosen, for the owner to hand back as `along`.
   */
  readonly onChange?:
    | ((held: ReadonlySet<Permission>, along: ReadonlySet<Permission>) => void)
    | undefined;
  /**
   * What of `held` came along with a tick, unchosen: unticking what brought it takes it away too.
   * Left out, everything held counts as chosen.
   */
  readonly along?: ReadonlySet<Permission>;
  /**
   * How the permissions any access brings show: as rows (the default), or, where they come with
   * whatever is held, as no row at all and counted nowhere, `noted` once under the outline.
   */
  readonly floor?: "rows" | "hidden" | "noted";
  readonly groups?: ReadonlyArray<GroupId>;
  /** Whether a permission is worth listing here at all: one held is always listed. */
  readonly listed?: (id: Permission) => boolean;
  /** Why a permission may not be ticked here, or `null`. One held can still be cleared. */
  readonly blocked?: (id: Permission) => string | null;
  /** Where it is held: each permission reads as what it does there. */
  readonly scope?: string;
  /** Read-only: list only what is held. Each group still counts out of all it lists. */
  readonly heldOnly?: boolean;
  /** Read-only: a filter from outside. Only the rows it matches show, in open groups. */
  readonly query?: string;
  /** Read-only: what brings each permission held, said at the end of its row. */
  readonly through?: ((id: Permission) => ReactNode) | undefined;
  /** Without a box of its own, where a row or a popover holds it: its glyphs and counts end on their edges. */
  readonly flush?: boolean;
}

const ALWAYS = () => true;
const NONE: ReadonlySet<Permission> = new Set();

/** What the outline says once, instead of a row each, of the permissions any access brings. */
export const FLOOR_NOTE = "Any access includes viewing status, usage and addresses.";

/** Of what `listed` lists, only what is held: the floor wherever it comes. */
const holding =
  (listed: (id: Permission) => boolean, held: ReadonlySet<Permission>, elsewhere: boolean) =>
  (id: Permission) =>
    listed(id) && (held.has(id) || brought(held, id, elsewhere));
const NEVER = () => null;

/** The groups an outline starts open: those with anything held, or while choosing, those half held. */
const opensOn = (
  groups: ReadonlyArray<GroupId>,
  countOf: (group: GroupId) => { readonly held: number; readonly total: number },
  editable: boolean,
): ReadonlySet<GroupId> =>
  new Set(
    groups.filter((group) =>
      editable ? stateOf(countOf(group)) === "some" : countOf(group).held > 0,
    ),
  );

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
  along = NONE,
  floor = "rows",
  groups = GROUP_IDS,
  listed: worth = ALWAYS,
  blocked: blockedAlone = NEVER,
  scope = "",
  heldOnly = false,
  query: outside,
  through,
  flush = false,
}: Props) {
  const held = settled(given, elsewhere);
  const blocked = blockedWith(held, blockedAlone);
  const listed = (id: Permission) =>
    (floor === "rows" || !isFloor(id)) && (given.has(id) || worth(id));
  const editable = onChange !== undefined;
  const [open, setOpen] = useState<ReadonlySet<GroupId>>(() =>
    opensOn(groups, (group) => countIn(group, held, listed, "", elsewhere), editable),
  );
  const [typed, setQuery] = useState("");
  const query = outside ?? typed;
  const drawn = heldOnly ? holding(listed, held, elsewhere) : listed;
  const [active, setActive] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const lines = linesOf(groups, drawn, (group) => open.has(group), query, scope);
  /** What a group unfolds, open or not: it goes on being drawn while it folds. */
  const rowsOf = (group: GroupId) => linesOf([group], drawn, ALWAYS, query, scope).slice(1);
  const shown = groups.filter((group) => inView(group, listed, "").length > 0);
  const unfolded = shown.every((group) => open.has(group));
  const stop = lines.find((line) => keyOf(line) === active) ?? lines[0];

  const fold = (group: GroupId) => setOpen(flipIn(open, group));
  const may = (id: Permission) =>
    !brought(held, id, elsewhere) && (held.has(id) || blocked(id) === null);
  const countOf = (group: GroupId) => countIn(group, held, listed, query, elsewhere, scope);
  const send = (next: Picked) => onChange?.(next.held, next.along);
  const toggle = (id: Permission) => {
    if (onChange === undefined || !may(id)) return;
    const change = held.has(id) ? droppedFrom : pickedOn;
    send(change(held, [id], along, elsewhere));
  };
  // A group's box reaches the rows on show that may change, and nothing else: it clears once all
  // of those are held, so a locked row in the group never leaves it ticking forever. With none,
  // it changes nothing and so says nothing.
  const tickGroup = (group: GroupId) => {
    if (onChange === undefined) return;
    const ids = inView(group, listed, query, scope).filter(may);
    if (ids.length === 0) return;
    const change = ids.every((id) => held.has(id)) ? droppedFrom : pickedOn;
    send(change(held, ids, along, elsewhere));
  };
  const tick = (line: Line) => {
    if (line.kind === "permission") toggle(line.id);
    else tickGroup(line.id);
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

  const row = (line: Line) => (
    <Row
      key={keyOf(line)}
      line={line}
      held={held}
      elsewhere={elsewhere}
      count={line.kind === "group" ? countOf(line.id) : undefined}
      blocked={blocked}
      listed={listed}
      through={editable ? undefined : through}
      editable={editable}
      focusable={stop !== undefined && keyOf(stop) === keyOf(line)}
      onFocus={() => setActive(keyOf(line))}
      onFold={fold}
      onTick={() => tick(line)}
    />
  );

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {editable ? (
        <Toolbar
          query={query}
          unfolded={unfolded}
          onQuery={setQuery}
          onFoldAll={() => setOpen(unfolded ? new Set() : new Set(shown))}
        />
      ) : null}
      <div className={cn(flush ? "-mx-2 px-1" : "rounded-lg border p-1")}>
        {lines.length === 0 ? (
          <NothingListed query={query} heldOnly={heldOnly} flush={flush} />
        ) : (
          <div
            ref={root}
            role="tree"
            aria-label={label}
            aria-multiselectable={editable || undefined}
            onKeyDown={onKeyDown}
          >
            <Branches lines={lines} rowsOf={rowsOf} row={row} />
          </div>
        )}
      </div>
      <Foot
        noted={floor === "noted"}
        count={editable ? tallyOf(held, listed, elsewhere, groups) : undefined}
      />
    </div>
  );
}

/** Every group as a fold of its rows. */
function Branches({
  lines,
  rowsOf,
  row,
}: {
  readonly lines: ReadonlyArray<Line>;
  readonly rowsOf: (group: GroupId) => ReadonlyArray<Line>;
  readonly row: (line: Line) => ReactNode;
}) {
  return lines.map((line) =>
    line.kind === "group" ? (
      <Disclosure.Root key={keyOf(line)} render={<div role="none" />} open={line.open}>
        {row(line)}
        <Disclosure.Panel role="group" aria-label={line.label}>
          {rowsOf(line.id).map(row)}
        </Disclosure.Panel>
      </Disclosure.Root>
    ) : null,
  );
}

/** An editable outline's filter, and the button that folds or unfolds every group. */
function Toolbar({
  query,
  unfolded,
  onQuery,
  onFoldAll,
}: {
  readonly query: string;
  readonly unfolded: boolean;
  readonly onQuery: (query: string) => void;
  readonly onFoldAll: () => void;
}) {
  const fold = unfolded ? "Fold all" : "Unfold all";
  return (
    <div className="flex items-center gap-2">
      <QuickFilter
        label="Filter permissions"
        className="min-w-0 flex-1"
        value={query}
        onChange={onQuery}
      />
      <Tooltip content={fold}>
        <Button
          variant="ghost"
          size="icon"
          className="ends-row"
          aria-label={fold}
          // A search opens what it finds.
          disabled={query.trim() !== ""}
          onClick={onFoldAll}
        >
          {unfolded ? <ChevronsDownUp /> : <ChevronsUpDown />}
        </Button>
      </Tooltip>
    </div>
  );
}

/** What an outline with no row says: nothing held, nothing to choose, or no match for the filter. */
function NothingListed({
  query,
  heldOnly,
  flush,
}: {
  readonly query: string;
  readonly heldOnly: boolean;
  readonly flush: boolean;
}) {
  const wanted = query.trim();
  const nothing = heldOnly ? "Nothing beyond what any access includes." : "Nothing to choose here.";
  return (
    <p
      className={cn(
        "text-muted-foreground",
        flush ? "px-2 text-xs" : "px-4 py-6 text-center text-sm",
      )}
    >
      {wanted === "" ? nothing : `No permission matches “${wanted}”.`}
    </p>
  );
}

interface RowProps {
  readonly held: ReadonlySet<Permission>;
  readonly elsewhere: boolean;
  /** A group's count, among the rows it shows. */
  readonly count: { readonly held: number; readonly total: number } | undefined;
  readonly blocked: (id: Permission) => string | null;
  readonly listed: (id: Permission) => boolean;
  readonly through: Props["through"];
  readonly editable: boolean;
  readonly focusable: boolean;
  readonly onFocus: () => void;
  readonly onFold: (group: GroupId) => void;
  readonly onTick: () => void;
}

const ROW =
  "flex min-h-8 cursor-pointer items-stretch rounded-md pr-1 focus-ring-inset hover:bg-muted/50 pointer-coarse:not-data-still:min-h-11";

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
            "size-4 text-muted-foreground duration-200 ease-panel motion-safe:transition-transform",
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
            className="flex size-6 items-center justify-center rounded-md hover:bg-foreground/10 pointer-coarse:h-11"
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
          name={GROUP_ICONS[line.id]}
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

/** Under the rows: the tally while choosing, and what any access brings, where it is not listed. */
function Foot({
  noted,
  count,
}: {
  readonly noted: boolean;
  readonly count: { readonly held: number; readonly total: number } | undefined;
}) {
  if (!noted && count === undefined) return null;
  return (
    <p className="text-xs text-pretty text-muted-foreground tabular-nums">
      {count === undefined ? null : (
        <span data-slot="tally">
          <span className="text-foreground">{count.held}</span> of {count.total} permissions
        </span>
      )}
      {noted && count !== undefined ? ". " : null}
      {noted ? FLOOR_NOTE : null}
    </p>
  );
}

/** How a permission's row stands: held or brought, refused with a reason, and whether it ticks. */
const standingOf = (
  {
    held,
    elsewhere,
    blocked,
    editable,
  }: Pick<RowProps, "held" | "elsewhere" | "blocked" | "editable">,
  id: Permission,
) => {
  const comes = brought(held, id, elsewhere);
  const on = held.has(id) || comes;
  const reason = comes ? null : blocked(id);
  const off = !on && reason !== null;
  return { comes, on, reason, off, tickable: editable && !comes && !off };
};

/** A permission: ticked when held, locked with its reason when it cannot be chosen. */
function PermissionRow({
  line,
  held,
  elsewhere,
  blocked,
  listed,
  through,
  editable,
  focusable,
  onFocus,
  onTick,
}: RowProps & { readonly line: Extract<Line, { readonly kind: "permission" }> }) {
  const { entry } = line;
  const { comes, on, reason, off, tickable } = standingOf(
    { held, elsewhere, blocked, editable },
    line.id,
  );
  return (
    <div
      role="treeitem"
      data-row={keyOf(line)}
      aria-level={line.depth + 1}
      aria-checked={on}
      aria-disabled={editable && !tickable ? true : undefined}
      tabIndex={focusable ? 0 : -1}
      // Only read, it needs no room for a finger.
      data-still={editable ? undefined : ""}
      className={cn(ROW, !tickable && "cursor-default")}
      onFocus={onFocus}
      onClick={tickable ? onTick : undefined}
    >
      {editable ? <span aria-hidden className="w-6 shrink-0" /> : null}
      <Rails line={line} />
      <Lead>
        {editable ? (
          <Tick state={on ? "on" : "off"} locked={!tickable} />
        ) : (
          <Mark held={on} comes={comes} />
        )}
      </Lead>
      <PermissionText
        entry={entry}
        on={on}
        comes={comes}
        off={off}
        warned={entry.warns !== null && (editable || on) && !off}
        reason={reason}
        beyond={editable ? beyondOf(line.id, listed) : []}
        source={<Source id={line.id} on={on} through={through} />}
      />
    </div>
  );
}

/** What brings a permission held, where the outline was told. */
function Source({
  id,
  on,
  through,
}: {
  readonly id: Permission;
  readonly on: boolean;
  readonly through: Props["through"];
}) {
  if (!on || through === undefined) return null;
  return <span className="text-xs text-muted-foreground">{through(id)}</span>;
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
  beyond,
  source,
}: {
  readonly entry: Permissions.Permission;
  readonly on: boolean;
  /** Held because anything else on the place brings it. */
  readonly comes: boolean;
  readonly off: boolean;
  readonly warned: boolean;
  readonly reason: string | null;
  /** What it brings from other groups, out of sight while its own is open. */
  readonly beyond: ReadonlyArray<Permissions.Permission>;
  readonly source?: ReactNode;
}) {
  return (
    <span className={cn(TEXT, "flex flex-1 flex-wrap items-baseline gap-x-2 pl-1")}>
      <span className={cn(!on && "text-foreground/70", (off || comes) && "text-muted-foreground")}>
        {entry.label}
      </span>
      {comes ? <LockNote>Comes with any access here</LockNote> : null}
      {warned ? <span className="text-xs text-warning-foreground">{entry.warns}</span> : null}
      {off ? null : <Beyond entries={beyond} />}
      {reason === null ? null : on ? (
        // Held, yet not this person's to give: theirs to clear, so it reads as a problem, not a lock.
        <span className="flex items-center gap-1 text-xs text-warning-foreground">
          <Icon name="alert" className="size-3 shrink-0" />
          {reason}
        </span>
      ) : (
        <LockNote>{reason}</LockNote>
      )}
      {source}
    </span>
  );
}

/** What a permission brings from other groups, with what those warn of. */
function Beyond({ entries }: { readonly entries: ReadonlyArray<Permissions.Permission> }) {
  if (entries.length === 0) return null;
  const warns = [...new Set(entries.flatMap((each) => (each.warns === null ? [] : [each.warns])))];
  return (
    <span className="basis-full text-xs text-muted-foreground">
      Also gives {quoted(entries.map((each) => each.label))}.
      {warns.length === 0 ? null : (
        <span className="text-warning-foreground"> {warns.join(" ")}</span>
      )}
    </span>
  );
}
