import { useCapability } from "../api/capabilities.ts";
import type { Schemas } from "../api/client.ts";
import { cn } from "../ui/cn.ts";
import { Tooltip } from "../ui/Tooltip.tsx";
import { FULL_MEANS, LEVEL_LABELS, LEVELS, type Level } from "./grid.ts";

const rank = (level: Level) => LEVELS.indexOf(level);

const lookOf = (level: Level, value: Level) => {
  if (level === value) return "bg-foreground text-background";
  return level !== "none" && rank(level) < rank(value)
    ? "bg-foreground/15 text-foreground"
    : "text-muted-foreground";
};

const STEP =
  "flex h-6 w-11 items-center justify-center rounded-sm text-2xs font-medium select-none";

function ShownStep({ level, value }: { readonly level: Level; readonly value: Level }) {
  return (
    <span aria-hidden className={cn(STEP, lookOf(level, value))}>
      {LEVEL_LABELS[level]}
    </span>
  );
}

function PickStep({
  level,
  value,
  hint,
  check,
  onChange,
}: {
  readonly level: Level;
  readonly value: Level;
  readonly hint: string;
  readonly check: Schemas["Check"] | null;
  readonly onChange: (level: Level) => void;
}) {
  const gate = useCapability(check);
  const blocked = level !== value && !gate.allowed;
  return (
    <Tooltip content={blocked ? `${hint} ${gate.reason ?? ""}` : hint}>
      <button
        type="button"
        role="radio"
        aria-checked={level === value}
        aria-label={LEVEL_LABELS[level]}
        disabled={blocked}
        className={cn(
          STEP,
          lookOf(level, value),
          "outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
          level !== value && "cursor-pointer hover:bg-foreground/10 hover:text-foreground",
        )}
        onClick={() => onChange(level)}
      >
        {LEVEL_LABELS[level]}
      </button>
    </Tooltip>
  );
}

function Step({
  level,
  value,
  meaning,
  warning,
  checkOf,
  onChange,
}: {
  readonly level: Level;
  readonly value: Level;
  readonly meaning: string;
  readonly warning: string | undefined;
  readonly checkOf: ((level: Level) => Schemas["Check"]) | undefined;
  readonly onChange: ((level: Level) => void) | undefined;
}) {
  const hint = [
    `${LEVEL_LABELS[level]}: ${meaning}.`,
    level === "full" ? FULL_MEANS : null,
    warning ?? null,
  ]
    .filter((part) => part !== null)
    .join(" ");
  if (onChange === undefined || checkOf === undefined) {
    return (
      <Tooltip content={hint}>
        <ShownStep level={level} value={value} />
      </Tooltip>
    );
  }
  return (
    <PickStep
      level={level}
      value={value}
      hint={hint}
      check={level === value ? null : checkOf(level)}
      onChange={onChange}
    />
  );
}

export function LevelSteps({
  means,
  warns,
  value,
  label,
  checkOf,
  onChange,
}: {
  readonly means: Partial<Readonly<Record<Level, string>>>;
  readonly warns?: Partial<Readonly<Record<Level, string>>> | undefined;
  readonly value: Level;
  readonly label: string;
  readonly checkOf?: (level: Level) => Schemas["Check"];
  readonly onChange?: (level: Level) => void;
}) {
  return (
    <div
      role={onChange === undefined ? "img" : "radiogroup"}
      aria-label={onChange === undefined ? `${label}: ${LEVEL_LABELS[value]}` : label}
      className="flex shrink-0 gap-0.5 rounded-md bg-muted/40 p-0.5 ring-1 ring-foreground/10 ring-inset"
    >
      {LEVELS.map((level) => {
        const meaning = means[level];
        return meaning === undefined ? (
          <span key={level} aria-hidden className={cn(STEP, "text-muted-foreground/40")}>
            –
          </span>
        ) : (
          <Step
            key={level}
            level={level}
            value={value}
            meaning={meaning}
            warning={warns?.[level]}
            checkOf={checkOf}
            onChange={onChange}
          />
        );
      })}
    </div>
  );
}
