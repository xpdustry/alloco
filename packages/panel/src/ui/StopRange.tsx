import { useRef, type PointerEvent } from "react";

import { indexOf } from "./sliderStops.ts";

// A typed value can fall between two stops. Step from that value, since
// the range's rounded index may already sit on the stop the user wants.
const adjacentStop = (key: string, stops: ReadonlyArray<number>, amount: number | null) => {
  const last = stops.length - 1;
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return last;
    case "ArrowLeft":
    case "ArrowDown":
    case "PageDown":
      return Math.max(
        0,
        stops.findLastIndex((stop) => stop < (amount ?? 0)),
      );
    case "ArrowRight":
    case "ArrowUp":
    case "PageUp": {
      const next = stops.findIndex((stop) => amount === null || stop > amount);
      return next === -1 ? last : next;
    }
    default:
      return undefined;
  }
};

const DRAG_THRESHOLD = 12;

const stopAt = (event: PointerEvent<HTMLSpanElement>, span: number) => {
  const track = (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect();
  const share = track.width > 0 ? (event.clientX - track.left) / track.width : 1;
  return Math.round(Math.min(1, Math.max(0, share)) * span);
};

export function StopRange({
  label,
  descriptionId,
  description,
  invalid,
  stops,
  valueText,
  amount,
  disabled = false,
  uncapped,
  onPreview,
  onPickIndex,
}: {
  readonly label: string;
  readonly descriptionId?: string | undefined;
  readonly description?: string | undefined;
  readonly invalid?: boolean;
  readonly stops: ReadonlyArray<number>;
  readonly valueText: string;
  readonly amount: number | null;
  readonly disabled?: boolean;
  readonly uncapped?: boolean;
  readonly onPreview: (stop: number | null) => void;
  readonly onPickIndex: (index: number) => void;
}) {
  const span = Math.max(1, stops.length - 1);
  const index = amount === null ? 0 : indexOf(stops, amount);
  const needsSnap = uncapped || stops[index] !== amount;
  const pickAt = (event: PointerEvent<HTMLSpanElement>) => {
    const next = stopAt(event, span);
    if (needsSnap || next !== index) onPickIndex(next);
  };
  const input = useRef<HTMLInputElement>(null);
  const touch = useRef<{
    id: number;
    x: number;
    y: number;
    axis: "pending" | "scroll" | "drag";
  } | null>(null);
  return (
    <>
      {/* Firefox on Android captures vertical swipes on a native range. Give
          pointers a separate track and keep the range for keyboard and assistive technology. */}
      <span
        aria-hidden
        data-slot="slider-gesture"
        data-disabled={disabled || undefined}
        className="peer absolute -inset-x-2 inset-y-0 z-10 cursor-pointer touch-pan-y touch-pinch-zoom select-none data-disabled:cursor-not-allowed"
        onPointerDown={(event) => {
          if (disabled || event.button !== 0 || !event.isPrimary) return;
          if (event.pointerType === "touch") {
            touch.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              axis: "pending",
            };
          } else {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            input.current?.focus({ preventScroll: true });
            pickAt(event);
          }
        }}
        onPointerMove={(event) => {
          if (event.pointerType !== "touch") {
            if (!disabled && event.currentTarget.hasPointerCapture(event.pointerId)) pickAt(event);
            return;
          }
          const start = touch.current;
          if (disabled || start?.id !== event.pointerId) return;
          if (start.axis === "pending") {
            const dx = Math.abs(event.clientX - start.x);
            const dy = Math.abs(event.clientY - start.y);
            if (Math.max(dx, dy) < DRAG_THRESHOLD) return;
            start.axis = dx >= 2 * dy ? "drag" : "scroll";
          }
          // The browser may still take over for scrolling. Only commit on release.
          if (start.axis === "drag") onPreview(stops[stopAt(event, span)] ?? null);
        }}
        onPointerUp={(event) => {
          const start = touch.current;
          if (start?.id !== event.pointerId) return;
          touch.current = null;
          onPreview(null);
          if (!disabled && start.axis === "drag") pickAt(event);
        }}
        onPointerCancel={(event) => {
          if (touch.current?.id !== event.pointerId) return;
          touch.current = null;
          onPreview(null);
        }}
      />
      <input
        ref={input}
        type="range"
        min={0}
        max={span}
        step={1}
        disabled={disabled}
        value={index}
        aria-label={label}
        aria-valuetext={valueText}
        aria-describedby={descriptionId}
        aria-description={description}
        aria-invalid={invalid || undefined}
        className="peer pointer-events-none absolute -inset-x-2 inset-y-0 opacity-0"
        onKeyDown={(event) => {
          if (disabled || !needsSnap) return;
          const to = adjacentStop(event.key, stops, amount);
          if (to === undefined) return;
          event.preventDefault();
          onPickIndex(to);
        }}
        onChange={(event) => onPickIndex(Number(event.target.value))}
      />
    </>
  );
}
