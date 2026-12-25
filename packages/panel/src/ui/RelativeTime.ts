import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip } from "effect/ui/kit";

import { ticks } from "./clock.ts";
import { TOOLTIP } from "./tooltipLook.ts";

const TICK = Duration.seconds(15);

const UNITS = [
  ["day", Duration.toMillis("1 day")],
  ["hour", Duration.toMillis("1 hour")],
  ["minute", Duration.toMillis("1 minute")],
] as const;

const MINUTE = UNITS[2];
const WEEK = Duration.toMillis("7 days");
const NOW = Duration.toMillis("45 seconds");

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });

export const formatExact = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", dateStyle: "medium", timeStyle: "medium" });

export const formatDate = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", day: "numeric", month: "short", year: "numeric" });

const formatDay = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", day: "numeric", month: "short" });

const isSameYear = (at: DateTime.Utc, now: DateTime.Utc) =>
  DateTime.toDateUtc(at).getFullYear() === DateTime.toDateUtc(now).getFullYear();

export const formatRelative = (at: DateTime.Utc, now: DateTime.Utc) => {
  const delta = DateTime.toEpochMillis(at) - DateTime.toEpochMillis(now);
  if (Math.abs(delta) > WEEK) return isSameYear(at, now) ? formatDay(at) : formatDate(at);
  if (Math.abs(delta) < NOW) return delta > Duration.toMillis(TICK) ? "in a moment" : "just now";
  const [unit, size] = UNITS.find(([, each]) => Math.abs(delta) >= each) ?? MINUTE;
  return relative.format(Math.round(delta / size), unit).replaceAll(".", "");
};

const isSameDay = (one: DateTime.Utc, other: DateTime.Utc) =>
  DateTime.toDateUtc(one).toDateString() === DateTime.toDateUtc(other).toDateString();

/** The calendar day an instant falls on, with its date or its weekday beside it. */
export const dayHeading = (at: DateTime.Utc, now: DateTime.Utc) => {
  const date = isSameYear(at, now) ? formatDay(at) : formatDate(at);
  if (isSameDay(at, now)) return { label: "Today", date };
  if (isSameDay(at, DateTime.subtract(now, { days: 1 }))) return { label: "Yesterday", date };
  return {
    label: date,
    date: DateTime.formatLocal(at, { locale: "en-GB", weekday: "long" }),
  };
};

export const formatDayHeading = (at: DateTime.Utc, now: DateTime.Utc) => dayHeading(at, now).label;

export const ReadClock = Command.make("ReadClock", {}, () => DateTime.now);

const RelativeTimeMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.DateTimeUtc },
  RequestedOpen: { open: Schema.Boolean },
});

export const RelativeTime = Html.component({
  name: "RelativeTime",
  props: Schema.Struct({ at: Schema.DateTimeUtc }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.DateTimeUtc), open: Schema.Boolean }),
  message: RelativeTimeMessage,
}).make({
  init: () => ({ now: null, open: false }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    RequestedOpen: ($, { open }) => $.evolve({ open }),
  },
  subscriptions: () => [
    Subscription.make(
      "ticks",
      Stream.map(ticks, (now) => RelativeTimeMessage.Ticked({ now })),
    ),
  ],
  view: (h, { now, open }) =>
    Tooltip(h, {
      props: { open, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => RelativeTimeMessage.RequestedOpen({ open: true }),
        RequestedClose: () => RelativeTimeMessage.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          tooltip
            .trigger(
              h.button.class(
                "cursor-help rounded-sm whitespace-nowrap underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 tabular-nums focus-ring pointer-coarse:pointer-events-none",
              ),
            )
            .attr("type", "button")
            .children(
              h.time
                .attr("datetime", DateTime.formatIso(h.props.at))
                .children(now === null ? formatDate(h.props.at) : formatRelative(h.props.at, now)),
            ),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(tooltip.popup(h.div.class(TOOLTIP.popup)).children(formatExact(h.props.at))),
        ),
    }),
});

const MomentMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.DateTimeUtc } });

/** A relative time inside a button, which cannot hold another button for the exact time. */
export const Moment = Html.component({
  name: "Moment",
  props: Schema.Struct({ at: Schema.DateTimeUtc }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.DateTimeUtc) }),
  message: MomentMessage,
}).make({
  init: () => ({ now: null }),
  update: { Ticked: ($, { now }) => $.set({ now }) },
  subscriptions: () => [nowStream((now) => MomentMessage.Ticked({ now }))],
  view: (h, { now }) =>
    h.time
      .attrs({ datetime: DateTime.formatIso(h.props.at) })
      .children(now === null ? formatDate(h.props.at) : formatRelative(h.props.at, now)),
});

export const nowStream = <M>(tick: (now: DateTime.Utc) => M) =>
  Subscription.make("now", Stream.map(ticks, tick));

export const isPast = (at: DateTime.Utc | null, now: DateTime.Utc | null) =>
  at !== null && now !== null && DateTime.isLessThanOrEqualTo(at, now);
