import type { CSSProperties } from "react";

import { cn } from "../ui/cn.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/shadcn/tooltip.tsx";
import {
  covers,
  mapPieces,
  offsetIn,
  pieceHint,
  placePieces,
  POOL_START,
  runsOf,
  type OrgRanges,
  type Placed,
} from "./portMap.ts";
import { MAX_PORT, sizeOf } from "./ports.ts";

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

const percent = (fraction: number) => `${fraction * 100}%`;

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
                  )}
                  style={{
                    left: percent(piece.left),
                    width: percent(piece.width),
                    ...(piece.kind === "reserved" ? HATCH : {}),
                  }}
                />
              }
            >
              {piece.kind === "own"
                ? runsOf(used.filter((port) => covers([piece], port))).map((run) => (
                    <span
                      key={run.fromPort}
                      aria-hidden
                      className="absolute inset-y-0 min-w-0.5 bg-black/55"
                      style={{
                        left: percent(offsetIn(piece, run.fromPort)),
                        width: percent(sizeOf(run) / sizeOf(piece)),
                      }}
                    />
                  ))
                : null}
            </TooltipTrigger>
            <TooltipContent className="font-mono tabular-nums">{hint(piece)}</TooltipContent>
          </Tooltip>
        ))}
      </div>
      <Axis placed={placed} />
      <Legend own={nameOf(own)} others={sets.some((set) => set.org !== own)} complete={complete} />
    </div>
  );
}

function Axis({ placed }: { readonly placed: ReadonlyArray<Placed> }) {
  const pool = placed.find((piece) => piece.fromPort === POOL_START);
  return (
    <div aria-hidden className="relative h-4 font-mono text-2xs text-muted-foreground tabular-nums">
      <span className="absolute left-0">1</span>
      {pool === undefined ? null : (
        <span className="absolute" style={{ left: percent(pool.left) }}>
          {POOL_START}
        </span>
      )}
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
