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

const DRAG_THRESHOLD = 8;

const stopAt = (event: PointerEvent<HTMLInputElement>, span: number) => {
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
  disabled,
  uncapped,
  onPickIndex,
}: {
  readonly label: string;
  readonly descriptionId?: string | undefined;
  readonly description?: string | undefined;
  readonly invalid?: boolean;
  readonly stops: ReadonlyArray<number>;
  readonly valueText: string;
  readonly amount: number | null;
  readonly disabled: boolean;
  readonly uncapped?: boolean;
  readonly onPickIndex: (index: number) => void;
}) {
  const span = Math.max(1, stops.length - 1);
  const index = amount === null ? 0 : indexOf(stops, amount);
  const needsSnap = uncapped || stops[index] !== amount;
  const pickAt = (event: PointerEvent<HTMLInputElement>) => {
    const next = stopAt(event, span);
    if (needsSnap || next !== index) onPickIndex(next);
  };
  // A native range can emit input on touch-down, before the browser decides
  // whether to scroll. Only a tap or a horizontal drag may change the limit.
  const touch = useRef<{ id: number; x: number; y: number; dragging: boolean } | null>(null);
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
      aria-describedby={descriptionId}
      aria-description={description}
      aria-invalid={invalid || undefined}
      className="peer absolute -inset-x-2 inset-y-0 z-10 cursor-pointer touch-pan-y touch-pinch-zoom opacity-0 disabled:cursor-not-allowed"
      onPointerDown={(event) => {
        if (disabled || event.button !== 0 || !event.isPrimary) return;
        if (event.pointerType === "touch") {
          touch.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            dragging: false,
          };
        } else if (needsSnap) pickAt(event);
      }}
      onPointerMove={(event) => {
        const start = touch.current;
        if (disabled || start?.id !== event.pointerId) return;
        if (!start.dragging) {
          const dx = Math.abs(event.clientX - start.x);
          if (dx < DRAG_THRESHOLD || dx <= Math.abs(event.clientY - start.y)) return;
          start.dragging = true;
        }
        pickAt(event);
      }}
      onPointerUp={(event) => {
        const start = touch.current;
        if (start?.id !== event.pointerId) return;
        touch.current = null;
        if (!disabled && (start.dragging || Math.abs(event.clientY - start.y) < DRAG_THRESHOLD))
          pickAt(event);
      }}
      onPointerCancel={(event) => {
        if (touch.current?.id === event.pointerId) touch.current = null;
      }}
      onKeyDown={(event) => {
        if (disabled || !needsSnap) return;
        const to = adjacentStop(event.key, stops, amount);
        if (to === undefined) return;
        event.preventDefault();
        onPickIndex(to);
      }}
      onChange={(event) => {
        if (!touch.current) onPickIndex(Number(event.target.value));
      }}
    />
  );
}
