import type { CSSProperties } from "react";

import { cn } from "../ui/cn.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import {
  covers,
  mapPieces,
  pieceHint,
  placeWithin,
  rangeWeight,
  runsOf,
  type OrgRanges,
  type Piece,
} from "./portMap.ts";
import { rangeLabel } from "./ports.ts";

const HATCH: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--muted-foreground) 35%, transparent) 0 1px, transparent 1px 4px)",
};

const FILL: Readonly<Record<Piece["kind"], string>> = {
  reserved: "",
  free: "bg-muted",
  own: "bg-addr-port",
  other: "bg-muted-foreground/50",
  clash: "bg-destructive",
};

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
  const pieces = mapPieces(sets, own);
  const nameOf = (org: string) => names.get(org) ?? "Another organisation";
  const hint = (piece: Piece) => pieceHint(piece, { own, nameOf, used, complete });
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)} data-slot="port-map">
      <div className="flex h-8 w-full overflow-x-auto overflow-y-hidden rounded-md" role="list">
        {pieces.map((piece) => (
          <Tooltip key={piece.fromPort}>
            <TooltipTrigger
              render={
                <div
                  role="listitem"
                  tabIndex={piece.kind === "own" || piece.kind === "clash" ? 0 : undefined}
                  aria-label={hint(piece)}
                  data-piece={piece.kind}
                  className={cn(
                    "@container relative flex min-w-1 basis-0 items-center justify-center overflow-hidden border-r border-card focus-ring-inset",
                    FILL[piece.kind],
                    piece.orgs.length > 0 && "min-w-7",
                  )}
                  style={{
                    flexGrow: rangeWeight(piece),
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
              {piece.kind === "own" ? (
                <span
                  aria-hidden
                  className={cn(
                    "relative rounded-sm bg-card/90 px-0.5 font-mono text-2xs text-foreground",
                    piece.fromPort !== piece.toPort
                      ? "hidden @min-[5rem]:block"
                      : piece.fromPort < 10_000
                        ? "hidden @min-[1.875rem]:block"
                        : "hidden @min-[2.5rem]:block",
                  )}
                >
                  {rangeLabel(piece)}
                </span>
              ) : null}
            </TooltipTrigger>
            <TooltipContent className="font-mono tabular-nums">{hint(piece)}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <Legend own={nameOf(own)} others={sets.some((set) => set.org !== own)} complete={complete} />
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
    <ul className="grid grid-cols-legend items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground sm:flex">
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
      <li className="sm:ml-auto">Log scale by range size</li>
    </ul>
  );
}
