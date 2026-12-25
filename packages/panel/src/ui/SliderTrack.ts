import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { overrunOf, positionOf, stopAfterKey } from "./sliderStops.ts";

const TrackMessage = UiSchema.TaggedEnum({
  Previewed: { share: Schema.NullOr(Schema.Finite) },
  Released: { share: Schema.Finite },
  PickedIndex: { index: Schema.Finite },
  PressedKey: { stop: Schema.Finite },
});
type TrackMessage = typeof TrackMessage.Type;

const TrackEvents = UiSchema.TaggedEnum({ Picked: { stop: Schema.Finite } });

const DRAG_THRESHOLD = 12;

const TrackGesture = Mount.makeStream("TrackGesture", {}, (track: HTMLElement) =>
  Stream.callback<TrackMessage>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listeners = new AbortController();
        const { signal } = listeners;
        const emit = (message: TrackMessage) => Queue.offerUnsafe(queue, message);
        const range = track.parentElement?.querySelector<HTMLInputElement>("input[type=range]");
        const shareOf = ({ clientX }: PointerEvent) => {
          const { left, width } = (track.parentElement ?? track).getBoundingClientRect();
          return width > 0 ? Math.min(1, Math.max(0, (clientX - left) / width)) : 1;
        };
        let touch: {
          readonly pointer: number;
          readonly x: number;
          readonly y: number;
          axis: "pending" | "scroll" | "drag";
        } | null = null;
        track.addEventListener(
          "pointerdown",
          (event) => {
            if (range?.disabled !== false || event.button !== 0 || !event.isPrimary) return;
            if (event.pointerType === "touch") {
              const { pointerId: pointer, clientX: x, clientY: y } = event;
              touch = { pointer, x, y, axis: "pending" };
              return;
            }
            event.preventDefault();
            track.setPointerCapture(event.pointerId);
            range.focus({ preventScroll: true });
            emit(TrackMessage.Released({ share: shareOf(event) }));
          },
          { signal },
        );
        track.addEventListener(
          "pointermove",
          (event) => {
            if (event.pointerType !== "touch") {
              if (track.hasPointerCapture(event.pointerId))
                emit(TrackMessage.Released({ share: shareOf(event) }));
              return;
            }
            if (touch?.pointer !== event.pointerId) return;
            if (touch.axis === "pending") {
              const across = Math.abs(event.clientX - touch.x);
              const along = Math.abs(event.clientY - touch.y);
              if (Math.max(across, along) < DRAG_THRESHOLD) return;
              touch.axis = across >= 2 * along ? "drag" : "scroll";
            }
            if (touch.axis === "drag") emit(TrackMessage.Previewed({ share: shareOf(event) }));
          },
          { signal },
        );
        track.addEventListener(
          "pointerup",
          (event) => {
            if (touch?.pointer !== event.pointerId) return;
            if (touch.axis === "drag") emit(TrackMessage.Released({ share: shareOf(event) }));
            touch = null;
          },
          { signal },
        );
        track.addEventListener(
          "pointercancel",
          (event) => {
            if (touch?.pointer !== event.pointerId) return;
            touch = null;
            emit(TrackMessage.Previewed({ share: null }));
          },
          { signal },
        );
        return listeners;
      }),
      (listeners) => Effect.sync(() => listeners.abort()),
    ),
  ),
);

export const percent = (share: number) => `${Math.min(1, Math.max(0, share)) * 100}%`;

const spanOf = (stops: ReadonlyArray<number>) => Math.max(1, stops.length - 1);

const SMOOTH = "motion-safe:transition-all motion-safe:duration-150";

const placeOf = (stops: ReadonlyArray<number>, amount: number | null, unlimited: boolean) => {
  if (amount !== null) return positionOf(stops, amount);
  return unlimited ? spanOf(stops) : 0;
};

const Excess = <M>(h: Html.H<M>, free: number) =>
  h.div
    .key("excess")
    .class("absolute inset-y-0 right-0 bg-destructive/20")
    .attr("data-slot", "resource-excess")
    .style({ left: percent(free) });

const Over = <M>(h: Html.H<M>, { from, to }: { readonly from: number; readonly to: number }) =>
  h.div
    .key("over")
    .class("absolute inset-y-0 bg-destructive", SMOOTH)
    .style({ left: percent(from), width: percent(to - from) });

const Tick = <M>(
  h: Html.H<M>,
  stop: number,
  at: number,
  { filled, toned }: { readonly filled: boolean; readonly toned: boolean },
) =>
  h.span
    .key(`${stop}`)
    .class(
      "absolute top-1/2 size-1 -translate-1/2 rounded-full",
      filled ? (toned ? "bg-background/70" : "bg-primary-foreground/60") : "bg-muted-foreground/40",
    )
    .attrs({
      "aria-hidden": "true",
      "data-slot": "resource-tick",
      "data-filled": filled ? "true" : undefined,
    })
    .style({ left: percent(at) });

/** A rail of uneven stops. A touch commits on release, because it may turn out to be a scroll. */
export const SliderTrack = Html.component({
  name: "SliderTrack",
  props: Schema.Struct({
    label: Schema.String,
    stops: Schema.Array(Schema.Finite),
    amount: Schema.NullOr(Schema.Finite),
    valueText: Schema.String,
    /** What the budget leaves, or null without a limit. */
    available: Schema.NullOr(Schema.Finite),
    unlimited: Schema.Boolean,
    disabled: Schema.Boolean,
    invalid: Schema.Boolean,
    tone: Schema.optionalKey(Schema.Struct({ fill: Schema.String, ring: Schema.String })),
  }),
  model: Schema.Struct({ preview: Schema.NullOr(Schema.Finite) }),
  message: TrackMessage,
  events: TrackEvents,
}).make({
  init: () => ({ preview: null }),
  update: {
    Previewed: ($, { share }) => {
      const { stops } = $.props;
      return $.set({
        preview: share === null ? null : (stops[Math.round(share * spanOf(stops))] ?? null),
      });
    },
    Released: ($, { share }) => {
      const { stops, amount, unlimited } = $.props;
      const stop = stops[Math.round(share * spanOf(stops))];
      const next = $.set({ preview: null });
      return stop === undefined || (!unlimited && stop === amount)
        ? next
        : next.emit(TrackEvents.Picked({ stop }));
    },
    PickedIndex: ($, { index }) => {
      const stop = $.props.stops[index];
      return stop === undefined ? $.model : $.emit(TrackEvents.Picked({ stop }));
    },
    PressedKey: ($, { stop }) => $.emit(TrackEvents.Picked({ stop })),
  },
  view: (h, { preview }) => {
    const { label, stops, amount, valueText, available, disabled, invalid, tone } = h.props;
    const span = spanOf(stops);
    const unlimited = h.props.unlimited && preview === null;
    const shown = preview ?? amount;
    const at = placeOf(stops, shown, unlimited) / span;
    const saved = placeOf(stops, amount, h.props.unlimited);
    const overrun =
      unlimited || available === null ? null : overrunOf(stops, shown, Math.max(0, available));
    const over = overrun !== null && overrun.to > overrun.from;
    const fill = tone?.fill ?? "bg-primary";
    return h.div
      .class("relative h-5 pointer-coarse:h-8")
      .attr("data-slot", "resource-track")
      .children(
        h.div
          .class(
            "absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-muted",
          )
          .attrs({ "aria-hidden": "true", "data-slot": "resource-rail" })
          .children(
            overrun === null || overrun.free >= 1 ? null : Excess(h, overrun.free),
            h.div
              .key("fill")
              .class("absolute inset-y-0 left-0", SMOOTH, unlimited ? "bg-primary/15" : fill)
              .style({ width: percent(unlimited ? 1 : over ? overrun.from : at) }),
            over ? Over(h, overrun) : null,
          ),
        h.span.class("contents").children(
          stops.map((stop, place) =>
            Tick(h, stop, place / span, {
              filled: !unlimited && place / span <= at,
              toned: tone !== undefined,
            }),
          ),
        ),
        h.span
          .class(
            "peer absolute -inset-x-2 inset-y-0 z-10 cursor-pointer touch-pan-y touch-pinch-zoom select-none data-disabled:cursor-not-allowed",
          )
          .attrs({
            "aria-hidden": "true",
            "data-slot": "slider-gesture",
            "data-swipe-ignore": "",
            "data-disabled": disabled ? "true" : undefined,
          })
          .onMount(TrackGesture()),
        h.input
          .class("peer pointer-events-none absolute -inset-x-2 inset-y-0 opacity-0")
          .disabled(disabled)
          .value(`${Math.round(saved)}`)
          .attrs({
            type: "range",
            min: "0",
            max: `${span}`,
            step: "1",
            "aria-label": label,
            "aria-invalid": invalid ? "true" : undefined,
            "aria-valuetext": valueText,
          })
          .on("input", (event) => TrackMessage.PickedIndex({ index: Number(event.value) }))
          .on(
            "keydown",
            ({ key }) => {
              const stop = stopAfterKey(key, stops, amount);
              return stop === undefined ? undefined : TrackMessage.PressedKey({ stop });
            },
            { preventDefault: true },
          ),
        h.span
          .class(
            cn(
              "pointer-events-none absolute top-1/2 size-4 -translate-1/2 rounded-full border-2 shadow-sm peer-focus-visible:ring-3 peer-focus-visible:ring-ring/35 peer-active:scale-125 peer-disabled:opacity-50 motion-safe:peer-hover:scale-110",
              SMOOTH,
              unlimited
                ? "border-muted-foreground/50 bg-muted peer-hover:border-primary"
                : cn(
                    "bg-background",
                    over ? "border-destructive" : (tone?.ring ?? "border-primary"),
                  ),
            ),
          )
          .attrs({ "aria-hidden": "true", "data-slot": "resource-thumb" })
          .style({ left: percent(at) }),
      );
  },
});
