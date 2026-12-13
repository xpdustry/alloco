import { Bytes } from "@alloco/contract/pure";
import { useId, type PointerEvent, type ReactNode } from "react";

import { cn } from "./cn.ts";
import { Checkbox, Input } from "./Field.tsx";
import { indexOf, overSpan, shownAmount, sliderView, type SliderView } from "./sliderStops.ts";

const percent = (share: number) => `${Math.min(1, Math.max(0, share)) * 100}%`;

const spanOf = (stops: ReadonlyArray<number>) => Math.max(1, stops.length - 1);

function Fill({ view, uncapped }: { readonly view: SliderView; readonly uncapped: boolean }) {
  const { at, free } = view;
  const over = overSpan(view);
  if (uncapped) {
    return (
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted">
        <div aria-hidden className="absolute inset-0 bg-primary/15" />
      </div>
    );
  }
  return (
    <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted">
      {free === null || free >= 1 ? null : (
        <div
          aria-hidden
          className="absolute inset-y-0 right-0 bg-destructive/20"
          style={{ left: percent(free) }}
        />
      )}
      <div
        aria-hidden
        className="absolute inset-y-0 left-0 bg-primary duration-150 motion-safe:transition-all"
        style={{ width: percent(over === null ? at : over.from) }}
      />
      {over === null ? null : (
        <div
          aria-hidden
          className="absolute inset-y-0 bg-destructive duration-150 motion-safe:transition-all"
          style={{ left: percent(over.from), width: percent(over.to - over.from) }}
        />
      )}
    </div>
  );
}

const KEY_STOPS: Readonly<Record<string, (span: number) => number>> = {
  ArrowLeft: (span) => span - 1,
  ArrowDown: (span) => span - 1,
  PageDown: (span) => span - 1,
  ArrowRight: (span) => span,
  ArrowUp: (span) => span,
  PageUp: (span) => span,
  Home: () => 0,
  End: (span) => span,
};

const stopAt = (event: PointerEvent<HTMLInputElement>, span: number) => {
  const track = (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect();
  const share = track.width > 0 ? (event.clientX - track.left) / track.width : 1;
  return Math.round(Math.min(1, Math.max(0, share)) * span);
};

const restingIndex = (stops: ReadonlyArray<number>, amount: number | null, uncapped: boolean) => {
  if (uncapped) return spanOf(stops);
  return amount === null ? 0 : indexOf(stops, amount);
};

function RangeInput({
  label,
  stops,
  valueText,
  index,
  disabled,
  uncapped,
  onPickIndex,
}: {
  readonly label: string;
  readonly stops: ReadonlyArray<number>;
  readonly valueText: string;
  readonly index: number;
  readonly disabled: boolean;
  readonly uncapped: boolean;
  readonly onPickIndex: (index: number) => void;
}) {
  const span = spanOf(stops);
  return (
    <input
      type="range"
      min={0}
      max={span}
      step={1}
      disabled={disabled}
      value={index}
      aria-label={label}
      aria-valuetext={valueText}
      className="peer absolute -inset-x-2 inset-y-0 z-10 cursor-pointer opacity-0 disabled:cursor-not-allowed"
      onPointerDown={(event) => {
        if (uncapped && event.button === 0) onPickIndex(stopAt(event, span));
      }}
      onKeyDown={(event) => {
        const to = KEY_STOPS[event.key];
        if (!uncapped || to === undefined) return;
        event.preventDefault();
        onPickIndex(to(span));
      }}
      onChange={(event) => onPickIndex(Number(event.target.value))}
    />
  );
}

const thumbTone = (view: SliderView, uncapped: boolean) => {
  if (uncapped) return "border-muted-foreground/50 bg-muted peer-hover:border-primary";
  return cn("bg-background", view.over ? "border-destructive" : "border-primary");
};

function Track({
  label,
  unit,
  stops,
  view,
  disabled,
  uncapped,
  onPick,
}: {
  readonly label: string;
  readonly unit: string;
  readonly stops: ReadonlyArray<number>;
  readonly view: SliderView;
  readonly disabled: boolean;
  readonly uncapped: boolean;
  readonly onPick: (stop: number) => void;
}) {
  const span = spanOf(stops);
  const { amount } = view;
  const at = uncapped ? 1 : view.at;
  const valueText = amount === null ? "Not set" : `${shownAmount(amount)} ${unit}`;
  return (
    <div className="relative h-5 pointer-coarse:h-8">
      <Fill view={view} uncapped={uncapped} />
      {stops.map((stop, index) => (
        <span
          key={stop}
          aria-hidden
          className={cn(
            "absolute top-1/2 size-1 -translate-1/2 rounded-full",
            !uncapped && index / span <= at ? "bg-primary-foreground/60" : "bg-muted-foreground/40",
          )}
          style={{ left: percent(index / span) }}
        />
      ))}
      <RangeInput
        label={label}
        stops={stops}
        valueText={uncapped ? "Unlimited" : valueText}
        index={restingIndex(stops, amount, uncapped)}
        disabled={disabled}
        uncapped={uncapped}
        onPickIndex={(index) => {
          const stop = stops[index];
          if (stop !== undefined) onPick(stop);
        }}
      />
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute top-1/2 size-4 -translate-1/2 rounded-full border-2 shadow-sm duration-150 peer-focus-visible:ring-3 peer-focus-visible:ring-ring/35 peer-disabled:opacity-50 motion-safe:transition-all motion-safe:peer-hover:scale-110",
          thumbTone(view, uncapped),
        )}
        style={{ left: percent(at) }}
      />
    </div>
  );
}

const labelPlace = (index: number, span: number) => {
  if (index === 0) return "";
  if (index === span) return "-translate-x-full";
  return cn(
    "-translate-x-1/2",
    span > 5 && (index % 2 === 1 || index === span - 1) && "max-sm:hidden",
  );
};

function StopLabels({
  stops,
  view,
  disabled,
  onPick,
}: {
  readonly stops: ReadonlyArray<number>;
  readonly view: SliderView;
  readonly disabled: boolean;
  readonly onPick: (stop: number) => void;
}) {
  const span = spanOf(stops);
  const { amount, freeAmount } = view;
  return (
    <div aria-hidden className="relative h-4">
      {stops.map((stop, index) => (
        <button
          key={stop}
          type="button"
          tabIndex={-1}
          disabled={disabled}
          className={cn(
            "absolute top-0 font-mono text-2xs text-muted-foreground tabular-nums transition-colors hover:text-foreground",
            labelPlace(index, span),
            amount === stop && "text-foreground",
            freeAmount !== null && stop > freeAmount && "text-destructive/70",
          )}
          style={{ left: percent(index / span) }}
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

function AmountBox({
  id,
  unit,
  value,
  onChange,
  disabled,
  placeholder,
  note,
  unlimited,
  onUnlimitedChange,
}: {
  readonly id: string;
  readonly unit: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
  readonly placeholder: string | undefined;
  readonly note: { readonly alarm: boolean } | null;
  readonly unlimited: boolean | undefined;
  readonly onUnlimitedChange: ((unlimited: boolean) => void) | undefined;
}) {
  const switched =
    unlimited === undefined ? null : (
      <Checkbox
        label="Unlimited"
        className="mr-1.5 text-xs text-muted-foreground"
        checked={unlimited}
        disabled={disabled}
        onCheckedChange={(checked) => onUnlimitedChange?.(checked)}
      />
    );
  if (unlimited === true) return switched;
  return (
    <>
      {switched}
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        aria-describedby={note === null ? undefined : `${id}-note`}
        aria-invalid={note?.alarm === true || undefined}
        className="h-8 w-20 min-w-0 text-right font-mono tabular-nums placeholder:font-sans sm:w-24 md:h-7 md:text-xs pointer-coarse:h-9"
        onChange={(event) => onChange(event.target.value)}
      />
      <span className="w-9 shrink-0 text-xs text-muted-foreground">{unit}</span>
    </>
  );
}

export function ResourceSlider({
  label,
  unit,
  stops,
  value,
  onChange,
  available,
  hint,
  error,
  disabled = false,
  placeholder,
  aside,
  unlimited,
  onUnlimitedChange,
  className,
}: {
  readonly label: string;
  readonly unit: string;
  readonly stops: ReadonlyArray<number>;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly available?: number | null | undefined;
  readonly hint?: ReactNode;
  readonly error?: string | null | undefined;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly aside?: ReactNode;
  readonly unlimited?: boolean;
  /** Fires with false before onChange when interacting with an unlimited slider so the final state update carries the selected amount. */
  readonly onUnlimitedChange?: (unlimited: boolean) => void;
  readonly className?: string | undefined;
}) {
  const id = useId();
  const uncapped = unlimited === true;
  const view = uncapped ? sliderView(stops, "", null) : sliderView(stops, value, available);
  const note = noteOf(view, unit, uncapped ? null : error, hint);
  const complains = error !== undefined || (available !== undefined && available !== null);
  const pick = (stop: number) => {
    if (uncapped) onUnlimitedChange?.(false);
    onChange(shownAmount(stop));
  };
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <label htmlFor={id} className="min-w-0 text-xs text-muted-foreground">
          {label}
        </label>
        <span className="ml-auto flex min-h-7 min-w-0 items-center gap-1.5">
          {aside}
          <AmountBox
            id={id}
            unit={unit}
            value={value}
            onChange={onChange}
            disabled={disabled}
            placeholder={placeholder}
            note={note}
            unlimited={unlimited}
            onUnlimitedChange={onUnlimitedChange}
          />
        </span>
      </div>
      <div className="mx-2">
        <Track
          label={label}
          unit={unit}
          stops={stops}
          view={view}
          disabled={disabled}
          uncapped={uncapped}
          onPick={pick}
        />
        <StopLabels stops={stops} view={view} disabled={disabled} onPick={pick} />
      </div>
      {/* A slider that can complain keeps its note's line, so crossing the budget never moves the box being typed in. */}
      {note === null && !complains ? null : (
        <p
          id={`${id}-note`}
          className={cn(
            "min-h-4 text-xs",
            note?.alarm === true ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {note?.text}
        </p>
      )}
    </div>
  );
}
