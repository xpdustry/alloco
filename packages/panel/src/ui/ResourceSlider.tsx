import { Bytes } from "@alloco/contract/pure";
import { Info } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { Checkbox, FormLabel, Input } from "./Field.tsx";
import { WideRow } from "./FieldRow.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./shadcn/popover.tsx";
import { overSpan, shownAmount, sliderView, type SliderView } from "./sliderStops.ts";
import { StopRange } from "./StopRange.tsx";

const percent = (share: number) => `${Math.min(1, Math.max(0, share)) * 100}%`;

const spanOf = (stops: ReadonlyArray<number>) => Math.max(1, stops.length - 1);

function Fill({ view, uncapped }: { readonly view: SliderView; readonly uncapped: boolean }) {
  const { at, free } = view;
  const over = overSpan(view);
  if (uncapped) {
    return (
      <div
        data-slot="resource-rail"
        className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted"
      >
        <div aria-hidden className="absolute inset-0 bg-primary/15" />
      </div>
    );
  }
  return (
    <div
      data-slot="resource-rail"
      className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted"
    >
      {free === null || free >= 1 ? null : (
        <div
          aria-hidden
          data-slot="resource-excess"
          className="absolute inset-y-0 right-0 bg-destructive/20"
          style={{ left: percent(free) }}
        />
      )}
      <div
        aria-hidden
        className="absolute inset-y-0 left-0 bg-primary motion-safe:transition-all motion-safe:duration-150"
        style={{ width: percent(over === null ? at : over.from) }}
      />
      {over === null ? null : (
        <div
          aria-hidden
          className="absolute inset-y-0 bg-destructive motion-safe:transition-all motion-safe:duration-150"
          style={{ left: percent(over.from), width: percent(over.to - over.from) }}
        />
      )}
    </div>
  );
}

const thumbTone = (view: SliderView, uncapped: boolean) => {
  if (uncapped) return "border-muted-foreground/50 bg-muted peer-hover:border-primary";
  return cn("bg-background", view.over ? "border-destructive" : "border-primary");
};

function Track({
  label,
  descriptionId,
  description,
  invalid,
  unit,
  stops,
  view,
  disabled,
  uncapped,
  onPick,
}: {
  readonly label: string;
  readonly descriptionId: string | undefined;
  readonly description: string | undefined;
  readonly invalid: boolean;
  readonly unit: string;
  readonly stops: ReadonlyArray<number>;
  readonly view: SliderView;
  readonly disabled: boolean;
  readonly uncapped: boolean;
  readonly onPick: (stop: number) => void;
}) {
  const span = spanOf(stops);
  const { amount } = view;
  const [preview, setPreview] = useState<number | null>(null);
  const display = preview === null ? view : sliderView(stops, String(preview), view.freeAmount);
  const showUnlimited = uncapped && preview === null;
  const noLimitHistory = uncapped && amount === null;
  const at = showUnlimited && amount === null ? 1 : display.at;
  const valueText = amount === null ? "Not set" : `${shownAmount(amount)} ${unit}`;
  return (
    <div data-slot="resource-track" className="relative h-5 pointer-coarse:h-8">
      <Fill view={display} uncapped={showUnlimited} />
      {stops.map((stop, index) => (
        <span
          key={stop}
          data-slot="resource-tick"
          data-filled={(!showUnlimited && index / span <= at) || undefined}
          aria-hidden
          className={cn(
            "absolute top-1/2 size-1 -translate-1/2 rounded-full",
            !showUnlimited && index / span <= at
              ? "bg-primary-foreground/60"
              : "bg-muted-foreground/40",
          )}
          style={{ left: percent(index / span) }}
        />
      ))}
      <StopRange
        descriptionId={descriptionId}
        description={description}
        invalid={invalid}
        label={label}
        stops={stops}
        valueText={uncapped ? "Unlimited" : valueText}
        amount={noLimitHistory ? (stops.at(-1) ?? null) : amount}
        disabled={disabled}
        uncapped={uncapped}
        onPreview={setPreview}
        onPickIndex={(index) => {
          const stop = stops[index];
          if (stop !== undefined) onPick(stop);
        }}
      />
      <span
        data-slot="resource-thumb"
        aria-hidden
        className={cn(
          "pointer-events-none absolute top-1/2 size-4 -translate-1/2 rounded-full border-2 shadow-sm peer-focus-visible:ring-3 peer-focus-visible:ring-ring/35 peer-disabled:opacity-50 motion-safe:transition-all motion-safe:duration-150 motion-safe:peer-hover:scale-110",
          thumbTone(display, showUnlimited),
        )}
        style={{ left: percent(at) }}
      />
    </div>
  );
}

function StopLabels({
  stops,
  amount,
  freeAmount,
  disabled,
  onPick,
}: {
  readonly stops: ReadonlyArray<number>;
  readonly amount: number | null;
  readonly freeAmount: number | null;
  readonly disabled: boolean;
  readonly onPick: (stop: number) => void;
}) {
  const span = spanOf(stops);
  const maxWidth = percent(1 / span);
  return (
    <div data-slot="resource-stops" aria-hidden className="relative h-4 pointer-coarse:h-11">
      {stops.map((stop, index) => (
        <button
          key={stop}
          type="button"
          data-selected={amount === stop || undefined}
          data-over={(freeAmount !== null && stop > freeAmount) || undefined}
          tabIndex={-1}
          disabled={disabled}
          className={cn(
            "absolute top-0 flex -translate-x-1/2 items-center justify-center font-mono text-2xs text-muted-foreground tabular-nums transition-colors hover:text-foreground pointer-coarse:size-11 phone:text-xs",
            span > 5 && index < span && (index % 2 === 1 || index === span - 1) && "max-sm:hidden",
            amount === stop && "text-foreground",
            freeAmount !== null && stop > freeAmount && "text-destructive",
          )}
          style={{
            left: percent(index / span),
            maxWidth,
          }}
          onClick={() => onPick(stop)}
        >
          {stop}
        </button>
      ))}
    </div>
  );
}

const noteOf = (
  view: SliderView,
  unit: string,
  error: string | null | undefined,
  hint: ReactNode,
) => {
  if (error !== null && error !== undefined) return { text: error, alarm: true };
  if (view.over && view.freeAmount !== null) {
    const remaining =
      unit === "GiB"
        ? Bytes.format(view.freeAmount * Bytes.GiB)
        : `${shownAmount(view.freeAmount)} ${unit}`;
    return {
      text: `Exceeds the ${remaining} remaining in the budget.`,
      alarm: true,
    };
  }
  return hint === undefined ? null : { text: hint, alarm: false };
};

interface AmountProps {
  readonly label: string;
  readonly unit: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly unlimited?: boolean;
  /** Fires with false before onChange when interacting with an unlimited slider so the final state update carries the selected amount. */
  readonly onUnlimitedChange?: (unlimited: boolean) => void;
}

interface ResourceParts {
  readonly label: ReactNode;
  readonly unlimited: ReactNode;
  readonly amount: ReactNode;
  readonly rail: ReactNode;
  readonly note: ReactNode;
}

const labelInSentence = (label: string) =>
  /^[A-Z]{2,}\b/u.test(label) ? label : label.toLowerCase();

function LabelInfo({ label, info }: { readonly label: string; readonly info: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        aria-label={`About ${labelInSentence(label)}`}
        className="touch-target relative inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground focus-ring hover:text-foreground"
      >
        <Info aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent side="top" className="w-fit max-w-xs px-3 py-1.5 text-xs">
        {info}
      </PopoverContent>
    </Popover>
  );
}

function AmountInput({
  id,
  unit,
  value,
  onChange,
  disabled = false,
  placeholder,
  unlimited = false,
  note,
  description,
}: AmountProps & {
  readonly id: string;
  readonly note: ReturnType<typeof noteOf>;
  readonly description: string | undefined;
}) {
  return (
    <>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        disabled={disabled || unlimited}
        placeholder={unlimited ? "∞" : placeholder}
        value={value}
        aria-describedby={note === null ? undefined : id + "-note"}
        aria-description={description}
        aria-invalid={note?.alarm === true || undefined}
        className="h-7 w-20 min-w-0 text-right font-mono tabular-nums placeholder:font-sans disabled:opacity-70 sm:w-24 desk:text-xs"
        onChange={(event) => onChange(event.target.value)}
      />
      <span className="w-8 shrink-0 text-xs text-muted-foreground sm:w-9 phone:w-10.5 phone:text-sm">
        {unit}
      </span>
    </>
  );
}

const stacked = ({ label, amount, rail, note }: ResourceParts, className: string | undefined) => (
  <div className={cn("flex min-w-0 flex-col gap-2", className)}>
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
      {label}
      <span
        data-slot="resource-amount"
        className="ml-auto flex min-h-7 min-w-0 items-center gap-1.5 pointer-coarse:min-h-11"
      >
        {amount}
      </span>
    </div>
    {/* Reserve half a 44px target at each end so every label centres on its tick. */}
    <div className="mx-5.5">{rail}</div>
    {note}
  </div>
);

interface ResourceSliderProps extends AmountProps {
  readonly stops: ReadonlyArray<number>;
  readonly available?: number | null | undefined;
  readonly hint?: ReactNode;
  readonly info?: ReactNode;
  readonly error?: string | null | undefined;
  readonly className?: string | undefined;
}

export function ResourceSlider({
  stops,
  available,
  hint,
  info,
  error,
  className,
  ...amount
}: ResourceSliderProps) {
  const { label, unit, value, onChange, disabled = false, unlimited, onUnlimitedChange } = amount;

  const id = useId();
  const uncapped = unlimited === true;
  const view = sliderView(stops, value, uncapped ? null : available);
  const note = noteOf(view, unit, uncapped ? null : error, hint);
  const description = typeof info === "string" ? info : undefined;
  const complains = error !== undefined || (available !== undefined && available !== null);
  const pick = (stop: number) => {
    if (uncapped) onUnlimitedChange?.(false);
    onChange(shownAmount(stop));
  };
  const labelEl = <FormLabel htmlFor={id}>{label}</FormLabel>;
  const parts: ResourceParts = {
    label:
      info === undefined ? (
        labelEl
      ) : (
        <span
          data-budget={unlimited === undefined ? undefined : "label"}
          className="inline-flex min-w-0 items-center gap-1"
        >
          {labelEl}
          <LabelInfo label={label} info={info} />
        </span>
      ),
    unlimited:
      unlimited === undefined ? null : (
        <Checkbox
          label="Unlimited"
          // The labelled row is the target, so it grows to 44 px on touch.
          className="min-h-7 text-xs text-muted-foreground sm:mr-1.5 pointer-coarse:min-h-11"
          checked={unlimited}
          disabled={disabled}
          onCheckedChange={(checked) => onUnlimitedChange?.(checked)}
        />
      ),
    amount: <AmountInput {...amount} id={id} note={note} description={description} />,
    rail: (
      <>
        <Track
          descriptionId={note === null ? undefined : id + "-note"}
          description={description}
          invalid={note?.alarm === true}
          label={label}
          unit={unit}
          stops={stops}
          view={view}
          disabled={disabled}
          uncapped={uncapped}
          onPick={pick}
        />
        <StopLabels
          stops={stops}
          amount={uncapped ? null : view.amount}
          freeAmount={view.freeAmount}
          disabled={disabled}
          onPick={pick}
        />
      </>
    ),
    // A slider that can complain keeps its note's line, so crossing the budget never moves the box being typed in.
    note:
      note === null && !complains ? null : (
        <p
          id={`${id}-note`}
          className={cn(
            "min-h-4 text-xs",
            note?.alarm === true ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {note?.text}
        </p>
      ),
  };
  if (unlimited === undefined) return stacked(parts, className);
  return (
    <div
      role="group"
      aria-label={label}
      data-budget-row=""
      data-uncapped={uncapped || undefined}
      className={className}
    >
      {parts.label}
      <div data-budget="rail">{parts.rail}</div>
      <div data-budget="amount">{parts.amount}</div>
      <div data-budget="unlimited">{parts.unlimited}</div>
      <div data-budget="note">{parts.note}</div>
    </div>
  );
}

/** A limit in a settings group: the rail takes the whole row, under the row's own kind of name. */
export function SliderRow({ error, ...props }: Omit<ResourceSliderProps, "className">) {
  return (
    <WideRow className="py-2.5">
      <ResourceSlider
        // On touch the stops keep their 44px targets, but sit under the rail and reach into the row's padding.
        className="pointer-coarse:[&_[data-slot=resource-stops]]:h-6 pointer-coarse:[&_[data-slot=resource-stops]_button]:items-start [&_label]:text-sm [&_label]:font-medium [&_label]:text-foreground"
        // Without a problem there is no line kept for one: nothing above it moves when it appears.
        error={error ?? undefined}
        {...props}
      />
    </WideRow>
  );
}
