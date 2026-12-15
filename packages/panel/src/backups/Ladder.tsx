import { useId, useState } from "react";

import type { Schemas } from "../api/client.ts";
import { Badge } from "../ui/Badge.tsx";
import { Button } from "../ui/Button.tsx";
import { cn } from "../ui/cn.ts";
import { Input } from "../ui/Field.tsx";
import { Icon } from "../ui/Icons.tsx";
import { FieldError } from "../ui/shadcn/field.tsx";
import { positionOf } from "../ui/sliderStops.ts";
import { StopRange } from "../ui/StopRange.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";

export type Tiers = Schemas["BackupTiers"];
type Tier = keyof Tiers;

interface TierView {
  readonly tier: Tier;
  readonly label: string;
  /** Tier color classes. Violet stays reserved for secrets. */
  readonly ink: string;
  readonly ring: string;
  readonly letter: string;
  readonly stops: ReadonlyArray<number>;
  readonly keep: number;
  readonly period?: { readonly hours: number; readonly unit: readonly [string, string] };
  readonly every?: string;
  readonly hint?: string;
}

const TIERS: ReadonlyArray<TierView> = [
  {
    tier: "last",
    label: "Latest",
    ink: "bg-muted-foreground",
    ring: "border-muted-foreground",
    letter: "",
    stops: [1, 2, 3, 5, 10],
    keep: 3,
    hint: "Always keeps the newest scheduled backups, regardless of interval. Does not trigger backups on its own.",
  },
  {
    tier: "hourly",
    label: "Hourly",
    ink: "bg-chart-4",
    ring: "border-chart-4",
    letter: "H",
    stops: [1, 2, 3, 4, 8, 12, 24, 48],
    keep: 24,
    period: { hours: 1, unit: ["hour", "hours"] },
    every: "Every hour",
  },
  {
    tier: "daily",
    label: "Daily",
    ink: "bg-chart-2",
    ring: "border-chart-2",
    letter: "D",
    stops: [1, 2, 3, 4, 5, 6, 7, 14, 30],
    keep: 7,
    period: { hours: 24, unit: ["day", "days"] },
    every: "Every day",
  },
  {
    tier: "weekly",
    label: "Weekly",
    ink: "bg-chart-3",
    ring: "border-chart-3",
    letter: "W",
    stops: [1, 2, 3, 4, 8, 12],
    keep: 4,
    period: { hours: 24 * 7, unit: ["week", "weeks"] },
    every: "Every week",
  },
  {
    tier: "monthly",
    label: "Monthly",
    ink: "bg-chart-1",
    ring: "border-chart-1",
    letter: "M",
    stops: [1, 2, 3, 6, 12, 24],
    keep: 6,
    period: { hours: 24 * 30, unit: ["month", "months"] },
    every: "Every month",
  },
];

const MAX_KEEP = 999;

const kept = (tiers: Tiers, tier: Tier) => tiers[tier] ?? 0;

const present = (tiers: Tiers) => TIERS.filter(({ tier }) => kept(tiers, tier) > 0);

const count = (n: number, [one, many]: readonly [string, string]) =>
  `${Number(n.toFixed(1))} ${n === 1 ? one : many}`;

const coverWords = (tier: Tier, keep: number): string => {
  if (tier === "hourly" && keep % 24 === 0) return coverWords("daily", keep / 24);
  if (tier === "daily" && keep % 7 === 0) return count(keep / 7, ["week", "weeks"]);
  if (tier === "weekly" && keep % 52 === 0) return count(keep / 52, ["year", "years"]);
  if (tier === "monthly" && keep % 12 === 0) return count(keep / 12, ["year", "years"]);
  const unit = TIERS.find((view) => view.tier === tier)?.period?.unit ?? ["backup", "backups"];
  return count(keep, unit);
};

const reachWords = (tier: Tier, keep: number) =>
  tier === "last" ? `Newest ${keep}` : coverWords(tier, keep);

const paceOf = (tiers: Tiers) => present(tiers).find((view) => view.every !== undefined);

const reachOf = (tiers: Tiers) =>
  present(tiers)
    .filter((view) => view.period !== undefined)
    .map((view) => ({ view, span: kept(tiers, view.tier) * (view.period?.hours ?? 0) }))
    .toSorted((a, b) => b.span - a.span)[0]?.view;

export const summaryOf = (tiers: Tiers) => {
  const pace = paceOf(tiers);
  const reach = reachOf(tiers);
  if (pace?.every === undefined || reach === undefined) return "No scheduled backups";
  return `${pace.every}, kept for ${coverWords(reach.tier, kept(tiers, reach.tier))}`;
};

const mostKept = (tiers: Tiers) =>
  present(tiers).reduce((sum, { tier }) => sum + kept(tiers, tier), 0);

const tierLine = (tier: Tier, label: string, keep: number) =>
  tier === "last"
    ? `Latest ${keep} ${keep === 1 ? "backup" : "backups"}`
    : `${label} for ${coverWords(tier, keep)}`;

export const tierLines = (tiers: Tiers) =>
  present(tiers).map(({ tier, label }) => tierLine(tier, label, kept(tiers, tier)));

export function Glyph({ tiers }: { readonly tiers: Tiers }) {
  const shown = present(tiers);
  return (
    <span aria-hidden className="flex h-1.5 w-14 shrink-0 gap-px overflow-hidden rounded-full">
      {shown.map(({ tier, ink }) => (
        <span
          key={tier}
          className={cn("h-full", ink)}
          style={{ flex: Math.log1p(kept(tiers, tier)) }}
        />
      ))}
      {shown.length === 0 ? <span className="h-full flex-1 bg-muted" /> : null}
    </span>
  );
}

const withTier = (tiers: Tiers, tier: Tier, keep: number | null): Tiers =>
  Object.fromEntries(
    TIERS.map(
      (view) => [view.tier, view.tier === tier ? keep : (tiers[view.tier] ?? null)] as const,
    ).filter((entry): entry is readonly [Tier, number] => entry[1] !== null),
  );

const freeTiers = (tiers: Tiers) =>
  TIERS.filter(({ tier }) => tiers[tier] === undefined).map(({ tier, label, ink, keep, hint }) => ({
    tier,
    label,
    ink,
    keep,
    hint,
  }));

const stopsOf = (tier: Tier) => TIERS.find((view) => view.tier === tier)?.stops ?? [];

const trackShare = (tier: Tier, keep: number) => {
  const stops = stopsOf(tier);
  return positionOf(stops, keep) / Math.max(1, stops.length - 1);
};

const parseKeep = (text: string) => {
  if (!/^\d+$/.test(text.trim())) return null;
  const keep = Number(text);
  return keep >= 1 && keep <= MAX_KEEP ? keep : null;
};

export const keptTiers = (tiers: Tiers): Tiers => {
  const entries = TIERS.map(({ tier }) => [tier, tiers[tier]] as const).filter(
    (entry): entry is readonly [Tier, number] => entry[1] !== undefined && entry[1] > 0,
  );
  return Object.fromEntries(entries);
};

type Typed = Partial<Record<Tier, string>>;

const invalidTiers = (tiers: Tiers, typed: Typed): ReadonlyArray<Tier> =>
  present(tiers)
    .map(({ tier }) => tier)
    .filter((tier) => typed[tier] !== undefined && parseKeep(typed[tier]) === null);

const settled = (typed: Typed, tier: Tier): Typed =>
  Object.fromEntries(Object.entries(typed).filter(([other]) => other !== tier));

const percent = (share: number) => `${Math.min(1, Math.max(0, share)) * 100}%`;

// Each stop label fills its share of the row, up to a 44px target. The end
// labels stay flush with the rail and reach only into the track's margin.
const labelBox = (index: number, span: number) => {
  const cell = `min(2.75rem, ${100 / span}%)`;
  const edge = `calc(${cell} / 2 + 0.5rem)`;
  if (index === 0) return { left: "-0.5rem", width: edge };
  if (index === span) return { right: "-0.5rem", width: edge };
  return { left: percent(index / span), width: cell };
};

const labelPlace = (index: number, span: number) => {
  if (index === 0) return "justify-start pl-2";
  if (index === span) return "justify-end pr-2";
  return cn("-translate-x-1/2 justify-center", span > 5 && index % 2 === 1 && "max-sm:hidden");
};

function Track({
  view,
  keep,
  disabled,
  onKeep,
}: {
  readonly view: TierView;
  readonly keep: number;
  readonly disabled: boolean;
  readonly onKeep: (keep: number) => void;
}) {
  const { stops } = view;
  const span = Math.max(1, stops.length - 1);
  const [preview, setPreview] = useState<number | null>(null);
  const at = trackShare(view.tier, preview ?? keep);
  return (
    <div className="mx-2 min-w-0">
      <div className="relative h-5 any-pointer-coarse:h-8">
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted">
          <div
            aria-hidden
            className={cn("absolute inset-y-0 left-0 transition-all duration-150", view.ink)}
            style={{ width: percent(at) }}
          />
        </div>
        {stops.map((stop, index) => (
          <span
            key={stop}
            aria-hidden
            className={cn(
              "absolute top-1/2 size-1 -translate-1/2 rounded-full",
              index / span <= at ? "bg-background/70" : "bg-muted-foreground/40",
            )}
            style={{ left: percent(index / span) }}
          />
        ))}
        <StopRange
          stops={stops}
          amount={keep}
          disabled={disabled}
          label={`${view.label} backups kept`}
          valueText={`${keep}, ${reachWords(view.tier, keep)}`}
          onPreview={setPreview}
          onPickIndex={(index) => {
            const stop = stops[index];
            if (stop !== undefined && stop !== keep) onKeep(stop);
          }}
        />
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1/2 size-4 -translate-1/2 rounded-full border-2 bg-background shadow-sm transition-all duration-150 peer-hover:scale-110 peer-focus-visible:ring-3 peer-focus-visible:ring-ring/35 peer-active:scale-125 peer-disabled:opacity-50",
            view.ring,
          )}
          style={{ left: percent(at) }}
        />
      </div>
      <div aria-hidden className="relative h-4 any-pointer-coarse:h-11">
        {stops.map((stop, index) => (
          <button
            key={stop}
            type="button"
            tabIndex={-1}
            disabled={disabled}
            className={cn(
              "absolute inset-y-0 flex items-start font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:text-foreground disabled:hover:text-muted-foreground",
              labelPlace(index, span),
              keep === stop && "font-medium text-foreground",
            )}
            style={labelBox(index, span)}
            onClick={() => onKeep(stop)}
          >
            {stop}
            {view.letter}
          </button>
        ))}
      </div>
    </div>
  );
}

const KEEP_PROBLEM = `Enter a whole number from 1 to ${MAX_KEEP}.`;

function KeepBox({
  view,
  keep,
  typed,
  invalid,
  note,
  disabled,
  onType,
  onSettle,
}: {
  readonly view: TierView;
  readonly keep: number;
  readonly typed: string | undefined;
  readonly invalid: boolean;
  /** The id of the problem shown while `invalid`. */
  readonly note: string;
  readonly disabled: boolean;
  readonly onType: (text: string) => void;
  readonly onSettle: () => void;
}) {
  return (
    <Input
      type="text"
      inputMode="numeric"
      aria-label={`${view.label} backup count`}
      aria-invalid={invalid || undefined}
      aria-describedby={invalid ? note : undefined}
      className="h-7 w-16 text-right font-mono tabular-nums md:text-xs pointer-coarse:h-10"
      disabled={disabled}
      value={typed ?? String(keep)}
      onChange={(event) => onType(event.target.value)}
      onBlur={() => {
        if (!invalid) onSettle();
      }}
    />
  );
}

function Lane({
  view,
  keep,
  typed,
  disabled,
  onKeep,
  onType,
  onSettle,
  onRemove,
}: {
  readonly view: TierView;
  readonly keep: number;
  readonly typed: string | undefined;
  readonly disabled: boolean;
  readonly onKeep: (keep: number) => void;
  readonly onType: (text: string) => void;
  readonly onSettle: () => void;
  readonly onRemove: () => void;
}) {
  const note = useId();
  const invalid = typed !== undefined && parseKeep(typed) === null;
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-1">
      <span className="flex w-28 min-w-0 shrink-0 items-center gap-2 pt-0.5">
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", view.ink)} />
        <span className="flex min-w-0 flex-col leading-tight">
          {view.hint === undefined ? (
            <span className="text-sm font-medium">{view.label}</span>
          ) : (
            <Tooltip content={view.hint}>
              <span className="inline-flex items-center gap-1 text-sm font-medium">
                {view.label}
                <Icon name="info" className="size-3 text-muted-foreground" />
              </span>
            </Tooltip>
          )}
          <span className="truncate text-xs text-muted-foreground tabular-nums">
            {reachWords(view.tier, keep)}
          </span>
        </span>
      </span>
      <div className="order-last w-full pt-1 sm:order-none sm:w-auto sm:min-w-0 sm:flex-1">
        <Track view={view} keep={keep} disabled={disabled} onKeep={onKeep} />
      </div>
      <span className="ml-auto flex items-center gap-1 sm:ml-0">
        <KeepBox
          view={view}
          keep={keep}
          typed={typed}
          invalid={invalid}
          note={note}
          disabled={disabled}
          onType={onType}
          onSettle={onSettle}
        />
        {disabled ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            className="touch-target text-muted-foreground pointer-coarse:size-10"
            aria-label={`Remove ${view.label.toLowerCase()} tier`}
            onClick={onRemove}
          >
            <Icon name="close" />
          </Button>
        )}
      </span>
      {invalid ? (
        <FieldError id={note} className="w-full text-right text-xs sm:order-last">
          {KEEP_PROBLEM}
        </FieldError>
      ) : null}
    </li>
  );
}

function Timeline({ tiers }: { readonly tiers: Tiers }) {
  const shown = present(tiers);
  const most = mostKept(tiers);
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-background/40 p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-medium">{summaryOf(tiers)}</span>
        {most === 0 ? null : (
          <Badge tone="outline" className="tabular-nums">
            Keeps up to {most} {most === 1 ? "backup" : "backups"}
          </Badge>
        )}
      </div>
      <div className="flex h-2 w-full gap-0.5">
        {shown.length === 0 ? <span className="h-full flex-1 rounded-full bg-muted" /> : null}
        {shown.map(({ tier, label, ink }) => (
          <span
            key={tier}
            className="flex h-full min-w-1.5 transition-all duration-150"
            style={{ flex: kept(tiers, tier) }}
          >
            <Tooltip className="h-full w-full" content={tierLine(tier, label, kept(tiers, tier))}>
              <span className={cn("h-full w-full rounded-full hover:opacity-80", ink)} />
            </Tooltip>
          </span>
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {shown.map(({ tier, label, ink }) => (
          <li key={tier} className="flex items-center gap-1.5 tabular-nums">
            <span aria-hidden className={cn("size-1.5 rounded-full", ink)} />
            {label} {kept(tiers, tier)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Reports whether all keep inputs hold valid counts; callers must block saving while invalid. */
export function LadderEditor({
  tiers,
  disabled,
  onChange,
  onValidChange,
}: {
  readonly tiers: Tiers;
  readonly disabled: boolean;
  readonly onChange: (tiers: Tiers) => void;
  readonly onValidChange?: (valid: boolean) => void;
}) {
  const free = freeTiers(tiers);
  const [typed, setTyped] = useState<Typed>({});
  const change = (nextTiers: Tiers, nextTyped: Typed) => {
    setTyped(nextTyped);
    onValidChange?.(invalidTiers(nextTiers, nextTyped).length === 0);
    if (nextTiers !== tiers) onChange(nextTiers);
  };
  const type = (tier: Tier, text: string) => {
    const keep = parseKeep(text);
    change(keep === null ? tiers : withTier(tiers, tier, keep), { ...typed, [tier]: text });
  };
  return (
    <div className="flex flex-col gap-3">
      <Timeline tiers={tiers} />
      {present(tiers).length === 0 ? (
        <p className="py-1 text-sm text-muted-foreground">
          No tiers configured. This policy will not run scheduled backups.
        </p>
      ) : (
        <ol className="flex flex-col gap-4 sm:gap-3 any-pointer-coarse:gap-1">
          {present(tiers).map((view) => (
            <Lane
              key={view.tier}
              view={view}
              keep={kept(tiers, view.tier)}
              typed={typed[view.tier]}
              disabled={disabled}
              onKeep={(keep) => change(withTier(tiers, view.tier, keep), settled(typed, view.tier))}
              onType={(text) => type(view.tier, text)}
              onSettle={() => change(tiers, settled(typed, view.tier))}
              onRemove={() => change(withTier(tiers, view.tier, null), settled(typed, view.tier))}
            />
          ))}
        </ol>
      )}
      {disabled || free.length === 0 ? null : (
        <div className="flex flex-wrap items-center gap-1.5 max-md:gap-y-5 any-pointer-coarse:gap-y-5">
          {free.map(({ tier, label, ink, keep, hint }) => (
            <Tooltip key={tier} content={hint}>
              <Button
                variant="outline"
                size="xs"
                className="touch-target rounded-full"
                aria-label={`Add ${label.toLowerCase()} tier`}
                onClick={() => change(withTier(tiers, tier, keep), settled(typed, tier))}
              >
                <Icon name="plus" />
                <span aria-hidden className={cn("size-1.5 rounded-full", ink)} />
                {label}
              </Button>
            </Tooltip>
          ))}
        </div>
      )}
    </div>
  );
}
