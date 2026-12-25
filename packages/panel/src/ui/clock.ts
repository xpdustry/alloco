import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

const TICK = Duration.seconds(15);
const MINUTE = Duration.toMillis("1 minute");
const HOUR = Duration.toMillis("1 hour");
const DAY = Duration.toMillis("1 day");

export const ticks = Stream.fromEffect(DateTime.now).pipe(
  Stream.concat(Stream.fromEffectSchedule(DateTime.now, Schedule.spaced(TICK))),
);

const upFor = (since: DateTime.Utc, now: DateTime.Utc) =>
  Math.max(0, DateTime.toEpochMillis(now) - DateTime.toEpochMillis(since));

const formatUptime = (since: DateTime.Utc, now: DateTime.Utc) => {
  const up = upFor(since, now);
  if (up < MINUTE) return "<1m";
  if (up < HOUR) return `${Math.floor(up / MINUTE)}m`;
  return up < 2 * DAY ? `${Math.floor(up / HOUR)}h` : `${Math.floor(up / DAY)}d`;
};

export const formatDuration = (since: DateTime.Utc, until: DateTime.Utc) => {
  const ms = upFor(since, until);
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) {
    const minutes = Math.floor((seconds % 3600) / 60);
    const hours = `${Math.floor(seconds / 3600)} h`;
    return minutes === 0 ? hours : `${hours} ${minutes} min`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const label = `${days} day${days === 1 ? "" : "s"}`;
  return hours === 0 ? label : `${label} ${hours} h`;
};

const UptimeMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.DateTimeUtc } });

/** How long a server has been up, in a badge that names its state. */
export const Uptime = Html.component({
  name: "Uptime",
  props: Schema.Struct({
    since: Schema.DateTimeUtc,
    /** Written out, for a sentence instead of a badge. */
    long: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.DateTimeUtc) }),
  message: UptimeMessage,
}).make({
  init: () => ({ now: null }),
  update: { Ticked: ($, { now }) => $.evolve({ now }) },
  subscriptions: () => [
    Subscription.make(
      "ticks",
      Stream.map(ticks, (now) => UptimeMessage.Ticked({ now })),
    ),
  ],
  view: (h, { now }) =>
    h.time
      .class("font-normal proportional-nums")
      .attr("datetime", DateTime.formatIso(h.props.since))
      .children(
        ...(now === null
          ? []
          : h.props.long === true
            ? [formatDuration(h.props.since, now)]
            : [
                h.span.attr("aria-hidden", "true").children(formatUptime(h.props.since, now)),
                h.span.class("sr-only").children(` for ${formatDuration(h.props.since, now)}`),
              ]),
      ),
});
