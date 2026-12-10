import { Loader2 } from "lucide-react";
import type { KeyboardEvent } from "react";

import { type Capability, useCapabilities } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { Tooltip } from "../ui/Tooltip.tsx";
import {
  type Category,
  FULL_MEANS,
  LEVEL_LABELS,
  LEVELS,
  type Level,
  type MatrixRow,
} from "./grid.ts";

const rank = (level: Level) => LEVELS.indexOf(level);

const CELLS = "grid w-38 shrink-0 grid-cols-4 gap-0.5";

const ABOVE = "Above your access.";

const hintOf = (row: MatrixRow, level: Level) =>
  [`${LEVEL_LABELS[level]}: ${row.means[level] ?? ""}.`, level === "full" ? FULL_MEANS : null]
    .filter((part) => part !== null)
    .join(" ");

type GateOf = (category: Category, level: Level) => Capability | null;

/**
 * One capability check per cell that could be picked, batched; `checkOf` names the action picking
 * it would take, or `null` when nothing needs checking (a token dropping a grant, say).
 */
export const useMatrixGates = (
  rows: ReadonlyArray<MatrixRow>,
  checkOf: ((category: Category, level: Level) => Schemas["Check"] | null) | null,
): GateOf => {
  const cells = rows.flatMap((row) =>
    row.locked || checkOf === null
      ? []
      : LEVELS.flatMap((level) => {
          if (row.means[level] === undefined) return [];
          const check = checkOf(row.id, level);
          return check === null ? [] : [{ category: row.id, level, check }];
        }),
  );
  const gates = useCapabilities(cells.map((cell) => cell.check));
  return (category, level) =>
    gates[cells.findIndex((cell) => cell.category === category && cell.level === level)] ?? null;
};

/** The dot a cell shows: a bar for None, a ring above the level, filled at and below it. */
function Dot({ level, value }: { readonly level: Level; readonly value: Level }) {
  const at = level === value;
  const under = level !== "none" && rank(level) < rank(value);
  if (level === "none") {
    return (
      <i className={cn("block h-0.5 w-2.5 rounded-full", at ? "bg-foreground" : "bg-border")} />
    );
  }
  return (
    <i
      className={cn(
        "block size-2.5 rounded-full border transition-colors",
        at && level === "full" && "border-destructive bg-destructive",
        at && level !== "full" && "border-foreground bg-foreground",
        under && "border-muted-foreground bg-muted-foreground",
        !at && !under && "border-border",
      )}
    />
  );
}

const CELL = "flex h-8 items-center justify-center rounded-md";

const pickedLook = (level: Level) =>
  level === "full"
    ? "bg-destructive/10 ring-1 ring-destructive/40 ring-inset"
    : "bg-muted ring-1 ring-border ring-inset";

function ShownCells({ row, value }: { readonly row: MatrixRow; readonly value: Level }) {
  return (
    <div role="img" aria-label={`${row.label}: ${LEVEL_LABELS[value]}`} className={CELLS}>
      {LEVELS.map((level) =>
        row.means[level] === undefined ? (
          <span key={level} aria-hidden className={CELL} />
        ) : (
          <Tooltip key={level} content={hintOf(row, level)} className="flex w-full">
            <span aria-hidden className={cn(CELL, "w-full", level === value && pickedLook(level))}>
              <Dot level={level} value={value} />
            </span>
          </Tooltip>
        ),
      )}
    </div>
  );
}

const step = (event: KeyboardEvent<HTMLDivElement>) => {
  const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (by === undefined) return;
  const radios = [
    ...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]:not(:disabled)"),
  ];
  const at = radios.findIndex((each) => each === document.activeElement);
  const next = radios[Math.min(radios.length - 1, Math.max(0, at + by))];
  if (next === undefined || at === -1) return;
  event.preventDefault();
  next.focus();
  next.click();
};

function PickCells({
  row,
  value,
  gateOf,
  onChange,
}: {
  readonly row: MatrixRow;
  readonly value: Level;
  readonly gateOf: GateOf | undefined;
  readonly onChange: (level: Level) => void;
}) {
  return (
    <div role="radiogroup" aria-label={row.label} className={CELLS} onKeyDown={step}>
      {LEVELS.map((level) => {
        if (row.means[level] === undefined) {
          return <span key={level} aria-hidden className={CELL} />;
        }
        const gate = level === value || row.locked ? null : (gateOf?.(row.id, level) ?? null);
        const blocked = row.locked || (gate !== null && !gate.allowed);
        const checking = gate?.state === "checking";
        return (
          <Tooltip
            key={level}
            content={blocked && !row.locked && !checking ? ABOVE : hintOf(row, level)}
            className="flex w-full"
          >
            <button
              type="button"
              role="radio"
              aria-checked={!row.locked && level === value}
              aria-label={LEVEL_LABELS[level]}
              tabIndex={level === value ? 0 : -1}
              disabled={blocked}
              className={cn(
                CELL,
                "w-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
                level === value && !row.locked
                  ? pickedLook(level)
                  : "cursor-pointer hover:bg-muted/60",
                "disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
              )}
              onClick={() => onChange(level)}
            >
              <Dot level={level} value={row.locked ? "none" : value} />
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/**
 * The one permission matrix: categories by `None · Read · Write · Full`, as tokens, node roles and
 * organisation roles all hold them. Read-only without `onChange`. `gateOf` says whether a level may
 * be picked; a denied one is disabled as above the viewer's own access.
 */
export function PermissionMatrix({
  label,
  rows,
  levels,
  gateOf,
  busy = null,
  onChange,
}: {
  readonly label: string;
  readonly rows: ReadonlyArray<MatrixRow>;
  readonly levels: Schemas["Levels"];
  readonly gateOf?: GateOf;
  /**
   * The category whose change is being saved: picks are ignored until it lands, and past a short
   * grace a spinner shows after its name, so fast saves never blink.
   */
  readonly busy?: Category | null;
  readonly onChange?: (category: Category, level: Level) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      aria-busy={busy !== null || undefined}
      className="overflow-hidden rounded-lg border border-border bg-background"
    >
      <div aria-hidden className="flex h-8 items-center gap-2 border-b border-border px-3">
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">Category</span>
        <span className={cn(CELLS, "text-center text-xs text-muted-foreground")}>
          {LEVELS.map((level) => (
            <span key={level}>{LEVEL_LABELS[level]}</span>
          ))}
        </span>
      </div>
      <div className="min-w-0 divide-y divide-border">
        {rows.map((row) => (
          <div
            key={row.id}
            data-category={row.id}
            className={cn(
              "flex min-h-11 items-center gap-2 px-3 py-1",
              row.id === "node" && "bg-muted/25",
            )}
          >
            <span
              className={cn(
                "flex min-w-0 flex-1 flex-col leading-tight",
                row.locked && "opacity-50",
              )}
            >
              <span className="flex items-center gap-1.5 text-sm font-medium">
                {row.label}
                {busy === row.id ? (
                  <Loader2
                    aria-hidden
                    data-slot="spinner"
                    className="size-3 animate-grace-spin text-muted-foreground opacity-0 motion-reduce:animate-grace-in"
                  />
                ) : null}
              </span>
              <span className="text-xs text-pretty text-muted-foreground">
                {row.locked ? "Node scope only" : row.subtitle}
              </span>
            </span>
            {onChange === undefined ? (
              <ShownCells row={row} value={levels[row.id]} />
            ) : (
              <PickCells
                row={row}
                value={levels[row.id]}
                gateOf={gateOf}
                onChange={(level) => {
                  if (busy === null && level !== levels[row.id]) onChange(row.id, level);
                }}
              />
            )}
          </div>
        ))}
      </div>
      <p className="flex flex-wrap gap-x-3 gap-y-0.5 border-t border-border px-3 py-2 text-xs text-muted-foreground">
        <span>
          <b className="font-medium text-foreground/80">Read</b> views
        </span>
        <span>
          <b className="font-medium text-foreground/80">Write</b> changes
        </span>
        <span>
          <b className="font-medium text-foreground/80">Full</b> deletes, reveals secrets, and
          manages access
        </span>
      </p>
    </div>
  );
}
