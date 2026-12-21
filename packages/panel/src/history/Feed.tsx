import {
  Archive,
  ArrowRight,
  Bot,
  Building2,
  Box,
  Folder,
  Globe,
  RefreshCw,
  RotateCw,
  Terminal,
  ChevronRight,
  CircleX,
  Cog,
  HardDrive,
  KeyRound,
  OctagonX,
  Play,
  SlidersHorizontal,
  Square,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  User,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { createContext, memo, use, useState, type ReactNode } from "react";

import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { dayHeading, Time, useNow } from "../ui/Time.tsx";
import { actorDisplay, type ActorView } from "./actor.ts";
import {
  groupReading,
  isGroup,
  readingOf,
  sameRow,
  type EventRow as Entry,
  type Group,
  type Item,
} from "./timeline.ts";
import {
  localSentence,
  namesServer,
  runSearchOf,
  serverTabOf,
  type Glyph,
  type Reading,
  type Tone,
} from "./verbs.ts";

export type UnitNames = ReadonlyMap<
  string,
  {
    readonly name: string;
    readonly org: string;
    readonly project?: Pick<Schemas["Project"], "id" | "name">;
  }
>;

const TONE: Readonly<Record<Tone, string>> = {
  up: "bg-success/10 text-success-foreground ring-success/25",
  down: "bg-destructive/10 text-destructive-foreground ring-destructive/30",
  cycle: "bg-info/10 text-info-foreground ring-info/25",
  self: "bg-warning/10 text-warning-foreground ring-warning/25",
  domain: "bg-addr-domain/10 text-addr-domain ring-addr-domain/25",
  plain: "bg-muted text-muted-foreground ring-border",
};

const GLYPH: Readonly<Record<Glyph, LucideIcon>> = {
  create: Box,
  project: Folder,
  domain: Globe,
  command: Terminal,
  console: SquareTerminal,
  redeploy: RefreshCw,
  restart: RotateCw,
  start: Play,
  stop: Square,
  halt: OctagonX,
  lost: CircleX,
  warn: TriangleAlert,
  disk: HardDrive,
  person: KeyRound,
  backup: Archive,
  delete: Trash2,
  recover: Wrench,
  other: SlidersHorizontal,
};

const fallbackName = (id: string) => `server …${id.slice(-6)}`;

function ServerName({
  unitId,
  units,
  linked,
}: {
  readonly unitId: string;
  readonly units: UnitNames;
  readonly linked: boolean;
}) {
  const unit = units.get(unitId);
  if (unit === undefined)
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="relative z-2 touch-pad rounded-sm font-medium underline decoration-dotted focus-ring"
            >
              {fallbackName(unitId)}
            </button>
          }
        />
        <TooltipContent>{unitId}</TooltipContent>
      </Tooltip>
    );
  const label = (
    <>
      {unit.project === undefined ? null : (
        <span className="font-normal text-muted-foreground">{unit.project.name} / </span>
      )}
      {unit.name}
    </>
  );
  if (!linked) return <span className="font-medium">{label}</span>;
  return (
    <Link to={paths.server(unit.org, unitId)} className="relative z-2 font-medium hover:underline">
      {label}
    </Link>
  );
}

function Sentence({
  entry,
  reading,
  units,
  here,
  linked = true,
}: {
  readonly entry: Entry;
  readonly reading: Reading;
  readonly units: UnitNames;
  readonly here: string | undefined;
  readonly linked?: boolean;
}) {
  if (entry.unitId !== null && entry.unitId === here) return localSentence(reading);
  if (entry.unitId === null || (!namesServer(entry.verb) && !units.has(entry.unitId)))
    return reading.before;
  return (
    <>
      {reading.before}
      {namesServer(entry.verb) ? " " : " on "}
      <ServerName unitId={entry.unitId} units={units} linked={linked} />
      {reading.after === "" ? null : ` ${reading.after}`}
    </>
  );
}

const sentenceText = (
  entry: Entry,
  units: UnitNames,
  here?: string,
  reading: Reading = readingOf(entry),
) => {
  if (entry.unitId !== null && entry.unitId === here) return localSentence(reading);
  if (entry.unitId === null || (!namesServer(entry.verb) && !units.has(entry.unitId)))
    return reading.before;
  const unit = units.get(entry.unitId);
  const name =
    unit?.project === undefined
      ? (unit?.name ?? fallbackName(entry.unitId))
      : `${unit.project.name} / ${unit.name}`;
  return [reading.before, namesServer(entry.verb) ? name : `on ${name}`, reading.after]
    .filter((part) => part !== "")
    .join(" ");
};

const MARK_TONE: Readonly<Record<ActorView["kind"], string>> = {
  system: "rounded-sm bg-foreground/10 text-foreground",
  agent: "bg-info/15 text-info-foreground",
  person: "",
  organisation: "",
};

const actorGlyph = (actor: ActorView) => {
  if (actor.kind === "agent") return <Bot />;
  if (actor.kind === "system") return <Cog />;
  if (actor.kind === "organisation") return <Building2 />;
  return actor.removed ? <User /> : actor.name.slice(0, 1).toUpperCase();
};

function ActorMark({ actor }: { readonly actor: ActorView }) {
  return (
    <Avatar
      size="sm"
      className={cn(
        "data-[size=sm]:size-4",
        actor.kind === "system" && "rounded-sm after:rounded-sm",
      )}
    >
      <AvatarFallback
        className={cn(
          "bg-accent font-medium group-data-[size=sm]/avatar:text-2xs [&_svg]:size-2.5",
          MARK_TONE[actor.kind],
        )}
      >
        {actorGlyph(actor)}
      </AvatarFallback>
    </Avatar>
  );
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const full = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

function Facts({ entry }: { readonly entry: Entry }) {
  const actor = actorDisplay(entry);
  const at = new Date(entry.at);
  return (
    <div className="col-start-2 flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground @xl:contents phone:justify-between">
      <span className="flex min-w-0 items-start gap-1.5 @xl:col-start-3 @xl:pt-1.5">
        <ActorMark actor={actor} />
        <span className="min-w-0 wrap-anywhere">
          <span className={actor.removed ? "italic" : "text-foreground/80"}>{actor.name}</span>
          {actor.owner === null ? null : <span className="block">agent of {actor.owner}</span>}
        </span>
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <time
              dateTime={entry.at}
              className="relative z-2 shrink-0 cursor-help font-mono tabular-nums underline decoration-muted-foreground/40 decoration-dotted underline-offset-2 @xl:pt-1.5"
            >
              {clock.format(at)}
            </time>
          }
        />
        <TooltipContent>{full.format(at)}</TooltipContent>
      </Tooltip>
    </div>
  );
}

const NOTE = "text-xs wrap-anywhere whitespace-pre-line text-muted-foreground";

/** A note up to this many lines long shows whole; a longer one shows `NOTE_SHOWN` until opened. */
const NOTE_LINES = 8;
const NOTE_SHOWN = 6;

/** What the feed was searched for, so a note opens where a hit is folded away. */
const FeedSearch = createContext("");

/** Whether any word of `search` is in `text`, matched as the node's search matches it. */
const foundIn = (text: string, search: string) => {
  const lower = text.toLowerCase();
  return search
    .toLowerCase()
    .split(/\s+/u)
    .some((word) => word !== "" && lower.includes(word));
};

/**
 * A note listing one thing per line can run to dozens of lines: past a few, the rest folds, so one
 * entry does not push the rest of the feed out of sight. The folded lines stay in the page, hidden
 * until the browser's find reaches them, and open when the feed's search is found in them. They
 * follow the button, so opening it reads on into them.
 */
function Note({ text }: { readonly text: string }) {
  const search = use(FeedSearch);
  const lines = text.split("\n");
  const folded = lines.slice(NOTE_SHOWN).join("\n");
  const found = foundIn(folded, search);
  const [fold, setFold] = useState({ open: found, search });
  if (fold.search !== search) setFold({ open: fold.open || found, search });
  if (lines.length <= NOTE_LINES) return <p className={NOTE}>{text}</p>;
  return (
    <Disclosure.Root open={fold.open} onOpenChange={(open) => setFold({ open, search })}>
      <p className={NOTE}>{lines.slice(0, NOTE_SHOWN).join("\n")}</p>
      <Button
        size="sm"
        variant="ghost"
        className="z-2 -ml-2.5 text-muted-foreground"
        render={<Disclosure.Trigger />}
      >
        {fold.open ? "Show fewer" : "Show all"}
      </Button>
      <Disclosure.Panel hiddenUntilFound>
        <p className={NOTE}>{folded}</p>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

function Line({
  entry,
  units,
  here,
  linked = true,
  cue,
  reading = readingOf(entry),
  aside,
}: {
  readonly entry: Entry;
  readonly units: UnitNames;
  readonly here: string | undefined;
  readonly linked?: boolean;
  readonly cue: "open" | "closed" | "go" | null;
  readonly reading?: Reading;
  /** In place of the note, for a group: when, unless the row's own time says it. */
  readonly aside?: ReactNode;
}) {
  const Glyph = GLYPH[reading.glyph];
  const note = aside ?? reading.note;
  return (
    <div className="grid grid-cols-activity items-start gap-x-2 gap-y-0.5 @sm:gap-x-3 @xl:grid-cols-activity-wide">
      <span
        className={cn(
          "relative row-span-2 flex size-7 items-center justify-center self-start rounded-md bg-card ring-1 ring-inset @xl:row-span-1 [&_svg]:size-3.5",
          TONE[reading.tone],
          aside !== undefined && "tile-stack",
        )}
      >
        <Glyph aria-hidden />
      </span>
      <div className="min-w-0 @xl:pt-1">
        <p className="text-sm leading-5 wrap-anywhere text-foreground phone:text-pretty">
          <Sentence entry={entry} reading={reading} units={units} here={here} linked={linked} />
        </p>
        {note === null ? null : aside === undefined && typeof note === "string" ? (
          <Note text={note} />
        ) : (
          <p className={NOTE}>{note}</p>
        )}
      </div>
      <Facts entry={entry} />
      {cue === "go" ? (
        <ArrowRight
          aria-hidden
          className="col-start-3 row-start-1 mt-1 size-4 text-muted-foreground transition group-hover/row:translate-x-0.5 group-hover/row:text-foreground motion-reduce:transition-none @xl:col-start-5 @xl:mt-1.5"
        />
      ) : cue === null ? null : (
        <ChevronRight
          aria-hidden
          className={cn(
            "col-start-3 row-start-1 mt-1 size-4 text-muted-foreground transition-transform duration-200 ease-panel group-hover/row:text-foreground motion-reduce:transition-none @xl:col-start-5 @xl:mt-1.5",
            cue === "open" && "rotate-90",
          )}
        />
      )}
    </div>
  );
}

interface Expand {
  readonly expand: boolean;
}

interface RowProps {
  readonly entry: Entry;
  readonly units: UnitNames;
  readonly here: string | undefined;
}

const BOX = "relative rounded-lg px-3 py-2";

function OperationRow({ operation, ...props }: RowProps & { readonly operation: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure.Root open={open} onOpenChange={setOpen}>
      <div
        className={cn(
          BOX,
          "group/row transition-colors hover:bg-muted/50 has-[[data-row]:focus-visible]:bg-muted/50 has-[[data-row]:focus-visible]:ring-3 has-[[data-row]:focus-visible]:ring-ring/35",
        )}
      >
        {open ? (
          <span
            aria-hidden
            data-rail=""
            className="absolute top-9 bottom-0 left-6.5 hidden border-l border-input group-last/entry:block"
          />
        ) : null}
        <Line {...props} cue={open ? "open" : "closed"} />
        <Disclosure.Trigger
          data-row
          aria-label={`${sentenceText(props.entry, props.units, props.here)}, details`}
          className="absolute inset-0 z-1 cursor-pointer rounded-lg outline-none"
        />
      </div>
      <Disclosure.Panel>
        <div className="pr-3 pb-1 pl-6.5">
          <OperationDetail operation={operation} timeline />
        </div>
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

function LinkRow({ to, ...props }: RowProps & { readonly to: string }) {
  return (
    <div
      className={cn(
        BOX,
        "group/row transition-colors hover:bg-muted/50 has-focus-visible:ring-3 has-focus-visible:ring-ring/35",
      )}
    >
      <Line {...props} linked={false} cue="go" />
      <Link
        to={to}
        aria-label={sentenceText(props.entry, props.units, props.here)}
        className="absolute inset-0 z-1 rounded-lg outline-none"
      />
    </div>
  );
}

const followUp = (entry: Entry, units: UnitNames, here: string | undefined) => {
  if (entry.operationId !== null || entry.unitId === null) return null;
  const unit = units.get(entry.unitId);
  if (unit === undefined) return null;
  const tab = serverTabOf(readingOf(entry));
  if (tab === "overview" && entry.unitId === here) return null;
  return `${paths.server(unit.org, entry.unitId, tab)}${tab === "console" ? runSearchOf(entry) : ""}`;
};

/** Rows that did not change are not drawn again when an entry comes in. */
const sameRowProps = (a: RowProps & Expand, b: RowProps & Expand) =>
  sameRow(a.entry, b.entry) && a.units === b.units && a.here === b.here && a.expand === b.expand;

const Row = memo(function Row({ expand, ...props }: RowProps & Expand) {
  const operation = props.entry.operationId;
  if (expand && operation !== null) return <OperationRow operation={operation} {...props} />;
  const to = followUp(props.entry, props.units, props.here);
  if (to !== null) return <LinkRow to={to} {...props} />;
  return (
    <div className={BOX}>
      <Line {...props} cue={null} />
    </div>
  );
}, sameRowProps);

const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();
const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const dated = { format: (at: Date) => `${dayMonth.format(at)} ${clock.format(at)}` };
const exact = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const exactDated = { format: (at: Date) => `${dayMonth.format(at)} ${exact.format(at)}` };

const oldestOf = (group: Group) => group.entries.at(-1) ?? group.entries[0];
const spansDays = (group: Group) => !sameDay(oldestOf(group).at, group.entries[0].at);

/**
 * From the oldest to the newest, with their dates when they are on different days. `null` when both
 * are the minute the row already shows.
 */
const span = (group: Group) => {
  const format = spansDays(group) ? dated : clock;
  const newest = format.format(new Date(group.entries[0].at));
  const oldest = format.format(new Date(oldestOf(group).at));
  return oldest === newest ? null : `${oldest} to ${newest}`;
};

/** An open group draws this many entries until asked for all. */
const SHOWN = 50;

/** One entry of a group: only what differs from the others, its time and its link. */
interface MemberProps extends RowProps {
  readonly dates: boolean;
}

const Member = memo(
  function Member({ entry, units, here, dates }: MemberProps) {
    const { note } = readingOf(entry);
    const at = new Date(entry.at);
    const to = followUp(entry, units, here);
    const said = `${sentenceText(entry, units, here)}, ${full.format(at)}`;
    return (
      <div className="group/row relative flex items-center gap-3 rounded-md py-1.5 pr-3 pl-12 text-xs transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/35 @sm:pl-13 pointer-coarse:min-h-11 [&:has(a)]:hover:bg-muted/50">
        <time
          aria-hidden
          dateTime={entry.at}
          className="shrink-0 font-mono text-muted-foreground tabular-nums"
        >
          {(dates ? exactDated : exact).format(at)}
        </time>
        <span aria-hidden className="min-w-0 flex-1 truncate font-mono text-foreground/80">
          {note}
        </span>
        {to === null ? (
          <span className="sr-only">{said}</span>
        ) : (
          <>
            <ArrowRight
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground transition group-hover/row:translate-x-0.5 group-hover/row:text-foreground motion-reduce:transition-none"
            />
            <Link to={to} aria-label={said} className="absolute inset-0 rounded-md outline-none" />
          </>
        )}
      </div>
    );
  },
  (a: MemberProps, b: MemberProps) =>
    sameRow(a.entry, b.entry) && a.units === b.units && a.here === b.here && a.dates === b.dates,
);

function GroupRow({
  group,
  units,
  here,
  open,
  onOpenChange,
}: {
  readonly group: Group;
  readonly units: UnitNames;
  readonly here: string | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [all, setAll] = useState(false);
  const [newest] = group.entries;
  const actor = actorDisplay(newest);
  const reading = groupReading(group);
  const when = span(group);
  const who = actor.owner === null ? actor.name : `${actor.name}, agent of ${actor.owner}`;
  const shown = all ? group.entries : group.entries.slice(0, SHOWN);
  return (
    <Disclosure.Root open={open} onOpenChange={onOpenChange}>
      <div
        className={cn(
          BOX,
          "group/row transition-colors hover:bg-muted/50 has-[[data-row]:focus-visible]:bg-muted/50 has-[[data-row]:focus-visible]:ring-3 has-[[data-row]:focus-visible]:ring-ring/35",
        )}
      >
        {/* The trigger's name says all of it, once. */}
        <div aria-hidden>
          <Line
            entry={newest}
            reading={reading}
            units={units}
            here={here}
            linked={false}
            cue={open ? "open" : "closed"}
            aside={when}
          />
        </div>
        <Disclosure.Trigger
          data-row
          aria-label={`${sentenceText(newest, units, here, reading)}, ${when ?? `at ${clock.format(new Date(newest.at))}`}, ${who}`}
          className="absolute inset-0 z-1 cursor-pointer rounded-lg outline-none"
        />
      </div>
      <Disclosure.Panel>
        <ol className="mt-0.5 mb-1 rounded-lg bg-muted/40 py-1">
          {shown.map((entry) => (
            <li key={entry.id}>
              <Member entry={entry} units={units} here={here} dates={spansDays(group)} />
            </li>
          ))}
        </ol>
        {shown.length === group.entries.length ? null : (
          <div className="pb-1 pl-12 @sm:pl-13">
            <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
              Show all {group.entries.length}
            </Button>
          </div>
        )}
      </Disclosure.Panel>
    </Disclosure.Root>
  );
}

const dayOf = (at: string, now: number) => dayHeading(at, now) ?? { label: at, date: "" };

/** The unit overview keeps the actor and time on screen, with details in Activity. */
export function RecentActivity({
  entries,
  unit,
  org,
}: {
  readonly entries: ReadonlyArray<Entry>;
  readonly unit: Pick<Schemas["Unit"], "id" | "name">;
  readonly org: string;
}) {
  if (entries.length === 0)
    return <p className="px-4 py-3 text-sm text-muted-foreground">No activity yet</p>;
  const units = new Map([[unit.id, { name: unit.name, org }]]);
  return (
    <ol className="divide-y divide-border/60">
      {entries.map((entry) => {
        const reading = readingOf(entry);
        const Glyph = GLYPH[reading.glyph];
        const actor = actorDisplay(entry);
        const to = followUp(entry, units, unit.id);
        return (
          <li
            key={entry.id}
            className={cn(
              "relative flex items-center gap-2.5 px-4 py-2",
              // On the row itself: painted by the link on top, it would grey out the words.
              to !== null && "hover:bg-muted/40",
            )}
          >
            <span
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-md ring-1 ring-inset",
                TONE[reading.tone],
              )}
            >
              <Glyph className="size-3.5" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 text-sm leading-5 wrap-anywhere phone:text-pretty">
                <Sentence entry={entry} reading={reading} units={units} here={unit.id} />
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {actor.name}
                {actor.owner === null ? null : ` (agent of ${actor.owner})`}
              </p>
            </div>
            <Time at={entry.at} className="relative z-2 text-xs text-muted-foreground" />
            {to === null ? null : (
              <Link
                to={to}
                aria-label={sentenceText(entry, units, unit.id)}
                className="absolute inset-0 focus-ring-inset"
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

const newestOf = (item: Item) => (isGroup(item) ? item.entries[0] : item);

/**
 * Each group keeps the key it had while it shares an entry with a group drawn before: neither a
 * live entry, nor the oldest leaving a full page, nor the next page makes it another row.
 */
const keysOf = (items: ReadonlyArray<Item>, before: ReadonlyMap<string, string>) => {
  const keys = new Map<Item, string>();
  const members = new Map<string, string>();
  const taken = new Set<string>();
  for (const item of items) {
    if (!isGroup(item)) {
      keys.set(item, item.id);
      continue;
    }
    const kept = item.entries
      .map((entry) => before.get(entry.id))
      .find((key) => key !== undefined && !taken.has(key));
    const key = kept ?? `group:${oldestOf(item).id}`;
    taken.add(key);
    keys.set(item, key);
    for (const entry of item.entries) members.set(entry.id, key);
  }
  return { keys, members };
};

const byDay = (items: ReadonlyArray<Item>) => {
  const days: Array<{ readonly key: string; readonly at: string; readonly items: Array<Item> }> =
    [];
  for (const item of items) {
    const { at } = newestOf(item);
    const key = new Date(at).toDateString();
    const last = days.at(-1);
    if (last?.key === key) last.items.push(item);
    else days.push({ key, at, items: [item] });
  }
  return days;
};

export function Feed({
  entries,
  units,
  here,
  expand = false,
  empty = "No activity yet",
  search = "",
}: {
  readonly entries: ReadonlyArray<Item>;
  readonly units: UnitNames;
  readonly here?: string;
  readonly expand?: boolean;
  readonly empty?: string;
  /** What the feed was searched for: a note folding a hit away opens on it. */
  readonly search?: string;
}) {
  const now = useNow();
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  // What each entry's group was called last time this drew, to carry keys and open groups on.
  const [drawn, setDrawn] = useState<{
    readonly entries: ReadonlyArray<Item>;
    readonly members: ReadonlyMap<string, string>;
  }>({ entries: [], members: new Map() });
  const { keys, members } = keysOf(entries, drawn.members);
  if (drawn.entries !== entries) setDrawn({ entries, members });
  const toggle = (key: string) => (open: boolean) => {
    const next = new Set(opened);
    if (open) next.add(key);
    else next.delete(key);
    setOpened(next);
  };
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <FeedSearch value={search}>
      <div className="@container">
        {byDay(entries).map((day) => {
          const { label, date } = dayOf(day.at, now);
          return (
            <section key={day.key} className="grid gap-y-1 py-2 first:pt-0 last:pb-0">
              <h3 className="flex items-center gap-1.5 text-xs after:ml-2 after:h-px after:flex-1 after:bg-border/60">
                <span className="font-medium text-foreground">{label}</span>
                <span className="text-muted-foreground">{date}</span>
              </h3>
              <ol className="-mx-3 min-w-0">
                {day.items.map((item) => {
                  const key = keys.get(item) ?? newestOf(item).id;
                  return (
                    <li key={key} className="group/entry relative">
                      <span
                        aria-hidden
                        data-rail=""
                        className="absolute top-9 -bottom-2 left-6.5 z-1 border-l border-input group-last/entry:hidden"
                      />
                      {isGroup(item) ? (
                        <GroupRow
                          group={item}
                          units={units}
                          here={here}
                          open={opened.has(key)}
                          onOpenChange={toggle(key)}
                        />
                      ) : (
                        <Row entry={item} units={units} here={here} expand={expand} />
                      )}
                    </li>
                  );
                })}
              </ol>
            </section>
          );
        })}
      </div>
    </FeedSearch>
  );
}
