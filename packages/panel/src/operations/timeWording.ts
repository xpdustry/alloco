import * as DateTime from "effect/DateTime";

export const dateAndTime = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", dateStyle: "medium", timeStyle: "short" });

export const durationBetween = (from: DateTime.Utc, to: DateTime.Utc) => {
  const ms = Math.max(0, DateTime.toEpochMillis(to) - DateTime.toEpochMillis(from));
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
};

export const preciseTime = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, {
    locale: "en-GB",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
