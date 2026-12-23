import { useQuery } from "@tanstack/react-query";
import {
  CircleDashed,
  CircleX,
  Clock3,
  Globe,
  LoaderCircle,
  OctagonX,
  Play,
  Square,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef } from "react";

import { recipesQuery } from "../api/catalog.ts";
import type { Schemas } from "../api/client.ts";
import { profileOf } from "../recipes/catalogue.ts";
import { namedArt, toneOf, type RecipeArt } from "../recipes/icons.ts";
import { RecipeMark } from "../recipes/RecipeIcon.tsx";
import { announce } from "../ui/Announcer.tsx";
import { cn } from "../ui/cn.ts";
import { Badge as ReuiBadge } from "../ui/reui/badge.tsx";
import { Tooltip as TooltipRoot, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import { StatusDot, type DotTone } from "../ui/StatusDot.tsx";
import { formatAbsolute, formatDuration, formatUptime, useNow } from "../ui/Time.tsx";
import { kindGlyphs } from "./KindGlyphs.tsx";

type Unit = Schemas["Unit"];
type UnitState = Schemas["UnitState"];

const STATES: Readonly<Record<UnitState, { readonly label: string; readonly tone: DotTone }>> = {
  new: { label: "New", tone: "idle" },
  waiting: { label: "Waiting", tone: "busy" },
  installing: { label: "Installing", tone: "busy" },
  building: { label: "Building", tone: "busy" },
  updating: { label: "Updating", tone: "busy" },
  starting: { label: "Starting", tone: "busy" },
  running: { label: "Running", tone: "ok" },
  stopping: { label: "Stopping", tone: "busy" },
  stopped: { label: "Stopped", tone: "idle" },
  halted: { label: "Halted", tone: "danger" },
};

const UNKNOWN = { label: "Unknown", tone: "idle" } as const;

const stateView = (state: UnitState | null) => (state === null ? UNKNOWN : STATES[state]);

type Look = "game" | "web" | "database" | "service";

type Kind = { readonly tone: Look; readonly label: string };

const GAME: Kind = { tone: "game", label: "Game" };
const SERVICE: Kind = { tone: "service", label: "Service" };
const APP_KINDS: ReadonlyArray<readonly [RegExp, Kind]> = [
  [
    /(?:postgres|mysql|mariadb|redis|valkey|mongo|clickhouse|sqlite)/u,
    { tone: "database", label: "Database" },
  ],
  [/(?:nginx|caddy|httpd|apache|node|next|nuxt|php|web|static)/u, { tone: "web", label: "Web" }],
];

const imageOf = (unit: Unit) => unit.config?.process?.image.toLowerCase() ?? "";

const kindOf = (unit: Unit): Kind =>
  unit.kind === "game"
    ? GAME
    : (APP_KINDS.find(([pattern]) => pattern.test(imageOf(unit)))?.[1] ?? SERVICE);

export const isActive = (state: UnitState | null) =>
  state !== null && state !== "stopped" && state !== "halted" && state !== "new";

const LOOK_ICON = { ...kindGlyphs, web: Globe };
const LOOK_CLASS: Readonly<Record<Look, string>> = {
  game: "bg-tone-game/12 text-tone-game ring-tone-game/25",
  web: "bg-tone-web/12 text-tone-web ring-tone-web/25",
  database: "bg-tone-database/12 text-tone-database ring-tone-database/25",
  service: "bg-tone-service/12 text-tone-service ring-tone-service/25",
};

const lookOf = (unit: Unit): Look => kindOf(unit).tone;

const MARK_RING: Readonly<Record<RecipeArt["tone"], string>> = {
  game: "ring-tone-game/25",
  web: "ring-tone-web/25",
  database: "ring-tone-database/25",
  service: "ring-tone-service/25",
  plain: "ring-border",
  light: "ring-black/10",
};

/**
 * The icon its recipe names, joined from the recipes list the server views already read. A
 * recipe out of sight or naming no icon this panel has keeps the kind's look.
 */
const useRecipeArt = (unit: Unit) => {
  const recipes = useQuery({ ...recipesQuery, enabled: unit.recipeId !== null });
  const recipe = recipes.data?.recipes.find((each) => each.id === unit.recipeId);
  return recipe === undefined ? undefined : namedArt(profileOf(recipe.latestRevision).icon);
};

export function KindTile({
  unit,
  size = "default",
  className,
}: {
  readonly unit: Unit;
  readonly size?: "sm" | "default" | "lg";
  readonly className?: string;
}) {
  const art = useRecipeArt(unit);
  const look = lookOf(unit);
  const Glyph = LOOK_ICON[look];
  return (
    <span
      aria-hidden
      className={cn(
        // Logos take a share of the tile, so callers resizing it for glyphs need not size them too.
        "inline-flex shrink-0 items-center justify-center rounded-md ring-1 ring-inset [&_svg[data-brand]]:size-3/5",
        size === "sm" && "size-6 [&_svg]:size-3.5",
        size === "default" && "size-8 [&_svg]:size-4",
        size === "lg" && "size-10 rounded-lg [&_svg]:size-5",
        art === undefined ? LOOK_CLASS[look] : `${toneOf(art)} ${MARK_RING[art.tone]}`,
        className,
      )}
    >
      {art === undefined ? <Glyph /> : <RecipeMark mark={art.mark} />}
    </span>
  );
}

const STATE_VARIANT = {
  ok: "success-light",
  busy: "info-light",
  idle: "outline",
  danger: "destructive-light",
  warn: "warning-light",
} as const;

const STATE_ICON: Readonly<Record<UnitState, LucideIcon>> = {
  new: CircleDashed,
  waiting: Clock3,
  installing: LoaderCircle,
  building: LoaderCircle,
  updating: LoaderCircle,
  starting: LoaderCircle,
  running: Play,
  stopping: LoaderCircle,
  stopped: Square,
  halted: OctagonX,
};

type Setup = NonNullable<Unit["setup"]>;

const SETUP: Readonly<
  Record<
    Setup["state"],
    { readonly label: string; readonly tone: DotTone; readonly icon: LucideIcon }
  >
> = {
  running: { label: "Setting up", tone: "busy", icon: LoaderCircle },
  needs_attention: { label: "Needs attention", tone: "warn", icon: TriangleAlert },
  failed: { label: "Setup failed", tone: "danger", icon: CircleX },
  cancelled: { label: "Setup cancelled", tone: "danger", icon: CircleX },
  done: { label: "Set up", tone: "ok", icon: Play },
};

export const isRunning = (unit: Unit) => unit.setup === null && unit.observedState === "running";

export const unexpectedStop = (unit: Unit) =>
  unit.observedState === "stopped" && unit.wantedState === "running" ? unit.runtime.cause : null;

export const unitView = (unit: Unit) => {
  if (unit.setup !== null) return SETUP[unit.setup.state];
  if (unexpectedStop(unit) !== null) {
    return { label: "Unexpected stop", tone: "warn", icon: TriangleAlert } as const;
  }
  return {
    ...stateView(unit.observedState),
    icon: unit.observedState === null ? CircleDashed : STATE_ICON[unit.observedState],
  };
};

export const needsAttention = (unit: Unit) => {
  const { tone } = unitView(unit);
  return tone === "warn" || tone === "danger";
};

const useAnnounceState = (name: string, label: string) => {
  const announced = useRef(label);
  // oxlint-disable-next-line alloco/no-unreasoned-state-sync -- tells assistive tech about a state change while the badge is on screen, not the state it mounted with.
  useEffect(() => {
    if (announced.current === label) return;
    announced.current = label;
    announce(`${name}: ${label}`);
  }, [name, label]);
};

function BadgeUptime({ since }: { readonly since: string }) {
  const now = useNow();
  return (
    <time dateTime={since} className="font-normal proportional-nums">
      <span aria-hidden>{formatUptime(since, now)}</span>
      <span className="sr-only">
        {" for "}
        {formatDuration(since, now)}
      </span>
    </time>
  );
}

function UptimeTooltipContent({ since }: { readonly since: string }) {
  const now = useNow();
  return (
    <TooltipContent>
      <span className="flex flex-col gap-0.5">
        <span>Up {formatDuration(since, now)}</span>
        <span className="text-muted-foreground">Started {formatAbsolute(since)}</span>
      </span>
    </TooltipContent>
  );
}

export function StateBadge({
  unit,
  uptime = true,
  tooltip = false,
  className,
}: {
  readonly unit: Unit;
  readonly uptime?: boolean;
  readonly tooltip?: boolean;
  readonly className?: string;
}) {
  const view = unitView(unit);
  const Glyph = view.icon;
  const startedAt = uptime && isRunning(unit) ? unit.runtime.startedAt : null;
  useAnnounceState(unit.name, view.label);
  const badge = (
    <ReuiBadge
      variant={STATE_VARIANT[view.tone]}
      className={cn("gap-1", tooltip && startedAt !== null && "cursor-help", className)}
    >
      <Glyph
        aria-hidden
        className={cn(
          "size-3",
          view.tone === "busy" &&
            Glyph === LoaderCircle &&
            "animate-busy-spin motion-reduce:animate-none",
          unit.observedState === "running" && "fill-current",
        )}
      />
      <span>{view.label}</span>
      {startedAt === null ? null : (
        <>
          <span aria-hidden className="mx-0.5 h-2.5 border-l border-current/30" />
          <BadgeUptime since={startedAt} />
        </>
      )}
    </ReuiBadge>
  );
  if (!tooltip || startedAt === null) return badge;
  return (
    <TooltipRoot>
      <TooltipTrigger render={<span tabIndex={0} className="inline-flex rounded-sm focus-ring" />}>
        {badge}
      </TooltipTrigger>
      <UptimeTooltipContent since={startedAt} />
    </TooltipRoot>
  );
}

const PILL_TONE: Readonly<Record<DotTone, string>> = {
  ok: "bg-success/12 text-success-foreground",
  busy: "bg-info/12 text-info-foreground",
  warn: "bg-warning/12 text-warning-foreground",
  danger: "bg-destructive/15 text-destructive-foreground",
  idle: "bg-muted text-muted-foreground",
};

/** Compact rounded pill for a phone, with how long a running server has been up when asked. */
export function StatePill({
  unit,
  size = "default",
  uptime = false,
}: {
  readonly unit: Unit;
  readonly size?: "default" | "row";
  readonly uptime?: boolean;
}) {
  const view = unitView(unit);
  const startedAt = uptime && isRunning(unit) ? unit.runtime.startedAt : null;
  useAnnounceState(unit.name, view.label);
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium whitespace-nowrap",
        PILL_TONE[view.tone],
        size === "row" &&
          "max-w-full gap-1 px-1.5 py-0 text-2xs whitespace-normal max-[23rem]:px-1",
      )}
    >
      <StatusDot tone={view.tone} className="size-1.5" />
      <span>{view.label}</span>
      {startedAt === null ? null : (
        <>
          <span aria-hidden className="mx-0.5 h-2.5 border-l border-current/30" />
          <BadgeUptime since={startedAt} />
        </>
      )}
    </span>
  );
}
