import * as DateTime from "effect/DateTime";

import { paths } from "../navigation/routes.ts";
import { placeById, type Places } from "../operations/placeChoices.ts";
import type { IconName } from "../ui/Icons.ts";
import { type EventRow, type Group, readingOf } from "./historyTimeline.ts";
import {
  type Glyph,
  localSentence,
  namesServer,
  type Reading,
  runSearchOf,
  serverTabOf,
  type Tone,
} from "./historyWording.ts";

export const ACTIVITY_TONES: Readonly<Record<Tone, string>> = {
  up: "bg-success/10 text-success-foreground ring-success/25",
  down: "bg-destructive/10 text-destructive-foreground ring-destructive/30",
  cycle: "bg-info/10 text-info-foreground ring-info/25",
  self: "bg-warning/10 text-warning-foreground ring-warning/25",
  domain: "bg-addr-domain/10 text-addr-domain ring-addr-domain/25",
  plain: "bg-muted text-muted-foreground ring-border",
};

export const ACTIVITY_ICONS: Readonly<Record<Glyph, IconName>> = {
  create: "box",
  project: "folder",
  domain: "globe",
  command: "terminal",
  console: "console",
  redeploy: "refresh",
  restart: "restart",
  start: "play",
  stop: "stop",
  halt: "halted",
  lost: "error",
  warn: "alert",
  disk: "storage",
  person: "key",
  backup: "archive",
  delete: "trash",
  recover: "wrench",
  other: "sliders",
};

export const activityClock = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", hour: "2-digit", minute: "2-digit" });

export const activityMoment = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, {
    locale: "en-GB",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });

const seconds = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, {
    locale: "en-GB",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

const dayMonth = (at: DateTime.Utc) =>
  DateTime.formatLocal(at, { locale: "en-GB", day: "numeric", month: "short" });

const isSameDay = (a: DateTime.Utc, b: DateTime.Utc) =>
  DateTime.toDateUtc(a).toDateString() === DateTime.toDateUtc(b).toDateString();

export const oldestOf = ({ entries }: Group) => entries.at(-1) ?? entries[0];

export const spansDays = (group: Group) => !isSameDay(oldestOf(group).at, group.entries[0].at);

export const memberTime = (at: DateTime.Utc, dated: boolean) =>
  dated ? `${dayMonth(at)} ${seconds(at)}` : seconds(at);

/** From the oldest entry to the newest, or null when both are in the minute the row shows. */
export const spanOf = (group: Group) => {
  const format = (at: DateTime.Utc) =>
    spansDays(group) ? `${dayMonth(at)} ${activityClock(at)}` : activityClock(at);
  const newest = format(group.entries[0].at);
  const oldest = format(oldestOf(group).at);
  return oldest === newest ? null : `${oldest} to ${newest}`;
};

export const unknownServer = (id: string) => `server …${id.slice(-6)}`;

export interface NamedServer {
  readonly name: string;
  readonly project: string | null;
}

export const serverIn = (places: Places, id: string): NamedServer | null => {
  const server = placeById(places, id);
  if (server === null) return null;
  const project = server.project === null ? null : placeById(places, server.project);
  return { name: server.name, project: project?.name ?? null };
};

/** Whether the sentence of an entry names its server, which it leaves out on that server's page. */
export const saysServer = (entry: EventRow, places: Places, here: string | null) =>
  entry.unitId !== null &&
  entry.unitId !== here &&
  (namesServer(entry.verb) || serverIn(places, entry.unitId) !== null);

export const sentenceOf = (
  entry: EventRow,
  reading: Reading,
  places: Places,
  here: string | null,
) => {
  if (entry.unitId !== null && entry.unitId === here) return localSentence(reading);
  if (entry.unitId === null || !saysServer(entry, places, here)) return reading.before;
  const server = serverIn(places, entry.unitId);
  const name =
    server === null
      ? unknownServer(entry.unitId)
      : server.project === null
        ? server.name
        : `${server.project} / ${server.name}`;
  return [reading.before, namesServer(entry.verb) ? name : `on ${name}`, reading.after]
    .filter((part) => part !== "")
    .join(" ");
};

/** Where an entry without steps leads: the part of the server it is about. */
export const followUpOf = (entry: EventRow, places: Places, here: string | null) => {
  if (entry.operationId !== null || entry.unitId === null) return null;
  if (entry.unitId !== here && serverIn(places, entry.unitId) === null) return null;
  const tab = serverTabOf(readingOf(entry));
  if (tab === "overview" && entry.unitId === here) return null;
  const to = paths.server(entry.unitId, tab, entry.organisationId);
  return `${to}${tab === "console" ? runSearchOf(entry) : ""}`;
};
