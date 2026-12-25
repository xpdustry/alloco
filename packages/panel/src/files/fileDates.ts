import * as DateTime from "effect/DateTime";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });
const sameYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const otherYear = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

const UNITS = [
  ["day", DAY],
  ["hour", HOUR],
  ["minute", MINUTE],
] as const;

export const shortDate = (at: DateTime.Utc, now: number | null): string => {
  const then = DateTime.toEpochMillis(at);
  if (now === null) return otherYear.format(then);
  const delta = then - now;
  if (Math.abs(delta) > 7 * DAY) {
    const year = (millis: number) => DateTime.getPart(DateTime.makeUnsafe(millis), "year");
    return (year(then) === year(now) ? sameYear : otherYear).format(then);
  }
  if (Math.abs(delta) < 45_000) return "just now";
  const [unit, size] = UNITS.find((each) => Math.abs(delta) >= each[1]) ?? UNITS[2];
  return relative.format(Math.round(delta / size), unit).replaceAll(".", "");
};
