import { Collapsible } from "@base-ui/react/collapsible";
import {
  Archive,
  ArrowRight,
  Bot,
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
  Trash2,
  TriangleAlert,
  User,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import type { Schemas } from "../api/client.ts";
import { Link } from "../navigation/Link.tsx";
import { paths } from "../navigation/router.ts";
import { OperationDetail } from "../operations/OperationDetail.tsx";
import { cn } from "../ui/cn.ts";
import { Avatar, AvatarFallback } from "../ui/shadcn/avatar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { dayHeading, Time, useNow } from "../ui/Time.tsx";
import { actorDisplay, type ActorView } from "./actor.ts";
import { readingOf, type EventRow as Entry } from "./timeline.ts";
import {
  localSentence,
  namesServer,
  runSearchOf,
  serverTabOf,
  type Glyph,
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
              className="relative z-2 rounded-sm font-medium underline decoration-dotted focus-ring"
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
  units,
  here,
  linked = true,
}: {
  readonly entry: Entry;
  readonly units: UnitNames;
  readonly here: string | undefined;
  readonly linked?: boolean;
}) {
  const reading = readingOf(entry);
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

const sentenceText = (entry: Entry, units: UnitNames, here?: string) => {
  const reading = readingOf(entry);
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
};

const actorGlyph = (actor: ActorView) => {
  if (actor.kind === "agent") return <Bot />;
  if (actor.kind === "system") return <Cog />;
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
    <div className="col-start-2 flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground max-md:justify-between @xl:contents">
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

function Line({
  entry,
  units,
  here,
  linked = true,
  cue,
}: {
  readonly entry: Entry;
  readonly units: UnitNames;
  readonly here: string | undefined;
  readonly linked?: boolean;
  readonly cue: "open" | "closed" | "go" | null;
}) {
  const reading = readingOf(entry);
  const Glyph = GLYPH[reading.glyph];
  return (
    <div className="grid grid-cols-activity items-start gap-x-2 gap-y-0.5 @sm:gap-x-3 @xl:grid-cols-activity-wide">
      <span
        className={cn(
          "row-span-2 flex size-7 items-center justify-center self-start rounded-md bg-card ring-1 ring-inset @xl:row-span-1 [&_svg]:size-3.5",
          TONE[reading.tone],
        )}
      >
        <Glyph aria-hidden />
      </span>
      <div className="min-w-0 @xl:pt-1">
        <p className="text-sm leading-5 wrap-anywhere text-foreground max-md:text-pretty">
          <Sentence entry={entry} units={units} here={here} linked={linked} />
        </p>
        {reading.note === null ? null : (
          <p className="text-xs wrap-anywhere text-muted-foreground">{reading.note}</p>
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
            "col-start-3 row-start-1 mt-1 size-4 text-muted-foreground transition-transform duration-200 group-hover/row:text-foreground motion-reduce:transition-none @xl:col-start-5 @xl:mt-1.5",
            cue === "open" && "rotate-90",
          )}
        />
      )}
    </div>
  );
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
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      <div
        className={cn(
          BOX,
          "group/row transition-colors hover:bg-muted/50 has-[[data-row]:focus-visible]:bg-muted/50 has-[[data-row]:focus-visible]:ring-3 has-[[data-row]:focus-visible]:ring-ring/35",
        )}
      >
        {open ? (
          <span
            aria-hidden
            className="absolute top-9 bottom-0 left-6.5 hidden w-px bg-input group-last/entry:block"
          />
        ) : null}
        <Line {...props} cue={open ? "open" : "closed"} />
        <Collapsible.Trigger
          data-row
          aria-label={`${sentenceText(props.entry, props.units, props.here)}, details`}
          className="absolute inset-0 z-1 cursor-pointer rounded-lg outline-none"
        />
      </div>
      <Collapsible.Panel className="collapsible-panel">
        <div className="pr-3 pb-1 pl-6.5">
          <OperationDetail operation={operation} timeline />
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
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

function Row({ expand, ...props }: RowProps & { readonly expand: boolean }) {
  const operation = props.entry.operationId;
  if (expand && operation !== null) return <OperationRow operation={operation} {...props} />;
  const to = followUp(props.entry, props.units, props.here);
  if (to !== null) return <LinkRow to={to} {...props} />;
  return (
    <div className={BOX}>
      <Line {...props} cue={null} />
    </div>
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
    return <p className="py-2 text-sm text-muted-foreground">No activity yet</p>;
  const units = new Map([[unit.id, { name: unit.name, org }]]);
  return (
    <ol className="divide-y divide-border/60">
      {entries.map((entry) => {
        const reading = readingOf(entry);
        const Glyph = GLYPH[reading.glyph];
        const actor = actorDisplay(entry);
        const to = followUp(entry, units, unit.id);
        return (
          <li key={entry.id} className="relative flex items-center gap-2.5 py-2">
            <span
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-md ring-1 ring-inset",
                TONE[reading.tone],
              )}
            >
              <Glyph className="size-3.5" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 text-sm leading-5 wrap-anywhere max-md:text-pretty">
                <Sentence entry={entry} units={units} here={unit.id} />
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
                className="absolute inset-0 rounded-md focus-ring hover:bg-muted/20"
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

const byDay = (entries: ReadonlyArray<Entry>) => {
  const days: Array<{ readonly key: string; readonly at: string; readonly entries: Array<Entry> }> =
    [];
  for (const entry of entries) {
    const key = new Date(entry.at).toDateString();
    const last = days.at(-1);
    if (last?.key === key) last.entries.push(entry);
    else days.push({ key, at: entry.at, entries: [entry] });
  }
  return days;
};

export function Feed({
  entries,
  units,
  here,
  expand = false,
  empty = "No activity yet",
}: {
  readonly entries: ReadonlyArray<Entry>;
  readonly units: UnitNames;
  readonly here?: string;
  readonly expand?: boolean;
  readonly empty?: string;
}) {
  const now = useNow();
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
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
              {day.entries.map((entry) => (
                <li key={entry.id} className="group/entry relative">
                  <span
                    aria-hidden
                    className="absolute top-9 -bottom-2 left-6.5 w-px bg-input group-last/entry:hidden"
                  />
                  <Row entry={entry} units={units} here={here} expand={expand} />
                </li>
              ))}
            </ol>
          </section>
        );
      })}
    </div>
  );
}
