import { Info, Loader2 } from "lucide-react";
import type { KeyboardEvent } from "react";

import { type Capability, useCapabilities } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { Popover, PopoverContent, PopoverTrigger, PopoverTitle } from "../ui/shadcn/popover.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { type Category, LEVEL_LABELS, LEVELS, type Level, type MatrixRow } from "./grid.ts";

const rank = (level: Level) => LEVELS.indexOf(level);

const CELLS = "grid w-38 shrink-0 grid-cols-4 gap-0.5";

const ABOVE = "Above your access.";

/** What a row shows: a level, or nothing where it is not known (a role this person cannot read). */
type Shown = Level | undefined;

const hintOf = (row: MatrixRow, level: Level) =>
  [`${LEVEL_LABELS[level]}: ${row.means[level] ?? ""}`, row.warns?.[level]]
    .filter(Boolean)
    .join(" ");

function PermissionHelp({
  row,
  value,
  busy,
}: {
  readonly row: MatrixRow;
  readonly value: Shown;
  readonly busy: boolean;
}) {
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        aria-label={`About ${row.label} permissions`}
        className="flex min-h-9 min-w-0 flex-1 flex-col justify-center rounded-md text-left leading-tight focus-ring pointer-coarse:min-h-10"
      >
        <span className="flex items-center gap-1 text-xs font-medium @xs/matrix:text-sm">
          {row.label}
          {busy ? (
            <Loader2
              aria-hidden
              data-slot="spinner"
              className="size-3 animate-grace-spin text-muted-foreground opacity-0 motion-reduce:animate-grace-in"
            />
          ) : (
            <Info aria-hidden className="size-3 text-muted-foreground" />
          )}
        </span>
        <span className="hidden text-xs text-pretty text-muted-foreground @sm/matrix:block">
          {row.locked ? "Node scope only" : row.subtitle}
        </span>
      </PopoverTrigger>
      <PopoverContent
        sticky
        side="top"
        align="start"
        className="max-w-(--available-width) overflow-y-auto p-3"
      >
        <PopoverTitle>{row.label} permissions</PopoverTitle>
        <p className="mb-1 text-xs text-muted-foreground">
          {row.locked ? "Node scope only" : row.subtitle}
        </p>
        <dl className="divide-y text-xs">
          {LEVELS.map((level) =>
            row.means[level] === undefined ? null : (
              <div key={level} className="flex gap-2 py-2 last:pb-0">
                <dt
                  className={cn(
                    "w-10 shrink-0 font-medium",
                    level === value && !row.locked && "text-brand",
                  )}
                >
                  {LEVEL_LABELS[level]}
                </dt>
                <dd>
                  {row.means[level]}
                  {row.warns?.[level] && (
                    <span className="mt-1 block text-warning-foreground">{row.warns[level]}</span>
                  )}
                </dd>
              </div>
            ),
          )}
        </dl>
      </PopoverContent>
    </Popover>
  );
}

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
function Dot({ level, value }: { readonly level: Level; readonly value: Shown }) {
  const at = level === value;
  const under = level !== "none" && value !== undefined && rank(level) < rank(value);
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
        !at && !under && "border-muted-foreground/75",
      )}
    />
  );
}

const CELL = "flex h-8 pointer-coarse:h-10 items-center justify-center rounded-md";

const pickedLook = (level: Level) =>
  level === "full"
    ? "bg-destructive/10 ring-1 ring-destructive/40 ring-inset"
    : "bg-muted ring-1 ring-border ring-inset";

const valueLabel = (value: Shown) => (value === undefined ? "Unknown" : LEVEL_LABELS[value]);

function ShownCells({ row, value }: { readonly row: MatrixRow; readonly value: Shown }) {
  return (
    <div role="img" aria-label={`${row.label}: ${valueLabel(value)}`} className={CELLS}>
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
  readonly value: Shown;
  readonly gateOf: GateOf | undefined;
  readonly onChange: (level: Level) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={row.label}
      aria-description={
        value === undefined ? "Unknown: given by a role you cannot read" : undefined
      }
      className={CELLS}
      onKeyDown={step}
    >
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
            content={
              blocked && !row.locked && !checking
                ? `${hintOf(row, level)} ${ABOVE}`
                : hintOf(row, level)
            }
            className="flex w-full"
          >
            <button
              type="button"
              role="radio"
              aria-checked={!row.locked && level === value}
              aria-label={LEVEL_LABELS[level]}
              aria-description={row.means[level]}
              tabIndex={level === (value ?? "none") ? 0 : -1}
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
  /** A category left out is not known, and shows no level. */
  readonly levels: Partial<Schemas["Levels"]>;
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
      className="@container/matrix min-w-0"
    >
      <div aria-hidden className="flex h-8 items-center gap-1 border-b">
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
              "flex min-h-10 items-center gap-1 py-0.5",
              row.id === "node" && "bg-muted/25",
            )}
          >
            <PermissionHelp row={row} value={levels[row.id]} busy={busy === row.id} />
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
      <p className="border-t py-2 text-xs text-muted-foreground">
        Higher levels include all lower permissions. Config Write can reveal secrets.
      </p>
    </div>
  );
}
