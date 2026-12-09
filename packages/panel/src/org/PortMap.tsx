import type { CSSProperties } from "react";

import { cn } from "../ui/cn.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import {
  covers,
  mapPieces,
  pieceHint,
  placePieces,
  placeWithin,
  POOL_START,
  positionOf,
  runsOf,
  type OrgRanges,
  type Placed,
} from "./portMap.ts";
import { MAX_PORT } from "./ports.ts";

const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 35%, transparent) 0 1px, transparent 1px 4px)",
};

const FILL: Readonly<Record<Placed["kind"], string>> = {
  reserved: "",
  free: "bg-muted",
  own: "bg-addr-port",
  other: "bg-muted-foreground/50",
  clash: "bg-destructive",
};

/** Held pieces draw over the unassigned ones around them: a single port is thinner than its minimum width. */
const LAYER: Readonly<Record<Placed["kind"], string>> = {
  reserved: "",
  free: "",
  own: "z-1",
  other: "z-1",
  clash: "z-1",
};

const AXIS_PORTS: ReadonlyArray<number> = [POOL_START, 4096, 16_384];

const percent = (fraction: number) => `${fraction * 100}%`;
const clampedLeft = (fraction: number, minWidth: string) =>
  `min(${percent(fraction)}, calc(100% - ${minWidth}))`;

export interface PortMapProps {
  readonly own: string;
  readonly sets: ReadonlyArray<OrgRanges>;
  readonly names: ReadonlyMap<string, string>;
  readonly used: ReadonlyArray<number>;
  readonly complete: boolean;
  readonly className?: string | undefined;
}

export function PortMap({ own, sets, names, used, complete, className }: PortMapProps) {
  const placed = placePieces(mapPieces(sets, own));
  const nameOf = (org: string) => names.get(org) ?? "Another organisation";
  const hint = (piece: Placed) => pieceHint(piece, { own, nameOf, used, complete });
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)} data-slot="port-map">
      <div className="relative h-6 w-full overflow-hidden rounded-md" role="list">
        {placed.map((piece) => (
          <Tooltip key={piece.fromPort}>
            <TooltipTrigger
              render={
                <div
                  role="listitem"
                  tabIndex={piece.kind === "own" || piece.kind === "clash" ? 0 : undefined}
                  aria-label={hint(piece)}
                  data-piece={piece.kind}
                  className={cn(
                    "absolute inset-y-0 min-w-0.75 overflow-hidden border-r border-card outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    FILL[piece.kind],
                    LAYER[piece.kind],
                  )}
                  style={{
                    left: clampedLeft(piece.left, "0.1875rem"),
                    width: percent(piece.width),
                    ...(piece.kind === "reserved" ? HATCH : {}),
                  }}
                />
              }
            >
              {piece.kind === "own"
                ? runsOf(used.filter((port) => covers([piece], port))).map((run) => {
                    const within = placeWithin(piece, run);
                    return (
                      <span
                        key={run.fromPort}
                        aria-hidden
                        className="absolute inset-y-0 min-w-0.5 bg-black/55"
                        style={{
                          left: clampedLeft(within.left, "0.125rem"),
                          width: percent(within.width),
                        }}
                      />
                    );
                  })
                : null}
            </TooltipTrigger>
            <TooltipContent className="font-mono tabular-nums">{hint(piece)}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <Axis />
      <Legend own={nameOf(own)} others={sets.some((set) => set.org !== own)} complete={complete} />
    </div>
  );
}

function Axis() {
  return (
    <div aria-hidden className="relative h-4 font-mono text-2xs text-muted-foreground tabular-nums">
      <span className="absolute left-0">1</span>
      {AXIS_PORTS.map((port) => (
        <span key={port} className="absolute" style={{ left: percent(positionOf(port)) }}>
          {port}
        </span>
      ))}
      <span className="absolute right-0">{MAX_PORT}</span>
    </div>
  );
}

function Swatch({
  className,
  style,
}: {
  readonly className?: string;
  readonly style?: CSSProperties;
}) {
  return <span aria-hidden className={cn("size-2.5 rounded-sm", className)} style={style} />;
}

function Legend({
  own,
  others,
  complete,
}: {
  readonly own: string;
  readonly others: boolean;
  readonly complete: boolean;
}) {
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <li className="flex items-center gap-1.5">
        <Swatch className="bg-addr-port" />
        {own}
      </li>
      {others ? (
        <li className="flex items-center gap-1.5">
          <Swatch className="bg-muted-foreground/50" />
          Other organisations
        </li>
      ) : null}
      <li className="flex items-center gap-1.5">
        <Swatch className="bg-muted" />
        {complete ? "Unassigned" : "Unassigned or private"}
      </li>
      <li className="flex items-center gap-1.5">
        <Swatch style={HATCH} />
        System ports
      </li>
    </ul>
  );
}
