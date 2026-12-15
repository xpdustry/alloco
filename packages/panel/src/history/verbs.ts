import type { HistoryVerbs } from "@alloco/contract/pure";

import type { ServerTab } from "../navigation/router.ts";
import { humanize } from "../operations/words.ts";

export type Tone = "up" | "down" | "cycle" | "self" | "domain" | "plain";

export type Glyph =
  | "create"
  | "project"
  | "domain"
  | "command"
  | "redeploy"
  | "restart"
  | "start"
  | "stop"
  | "halt"
  | "lost"
  | "warn"
  | "disk"
  | "person"
  | "backup"
  | "delete"
  | "recover"
  | "other";

export interface Reading {
  readonly before: string;
  readonly after: string;
  /** Replacement for `before` when the subject server is omitted on its own page. */
  readonly beforeLocal?: string;
  /** Full sentence override when the subject server is omitted on its own page. */
  readonly local?: string;
  readonly glyph: Glyph;
  readonly tone: Tone;
  readonly note: string | null;
}

export const localSentence = (reading: Reading) =>
  reading.local ??
  [reading.beforeLocal ?? reading.before, reading.after].filter((part) => part !== "").join(" ");

type Detail = Readonly<Record<string, string | number | boolean | null>>;

const minutes = (ms: unknown) =>
  typeof ms === "number" ? ` (${Math.round(ms / 60_000)} min)` : "";

/** `host:port/name@sha256:abc…` as the first 12 hex digits of its hash. */
const digestOf = (digest: string) => {
  const bare = digest.slice(digest.lastIndexOf("@") + 1);
  const hash = bare.slice(bare.indexOf(":") + 1);
  return hash.slice(0, 12);
};

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** History keeps a command's program and how many arguments it took, never the arguments. */
const commandNote = (detail: Detail) => {
  const program = text(detail["program"]);
  const args = typeof detail["args"] === "number" ? detail["args"] : 0;
  if (program === null) return null;
  return args === 0 ? program : `${program} (${args} argument${args === 1 ? "" : "s"})`;
};

const routingNote = (detail: Detail) => {
  const redirect = text(detail["redirect"]);
  if (redirect !== null) return `Redirects to ${redirect}`;
  const routes = text(detail["routes"]);
  return routes === null ? "Proxies every path to its server" : `Routes ${routes}`;
};

const ending = (detail: Detail) => {
  const cause = text(detail["cause"]);
  const code = typeof detail["exitCode"] === "number" ? `exit code ${detail["exitCode"]}` : null;
  if (cause !== null && code !== null) return `${cause.replace(/\.+$/u, "")} (${code})`;
  return cause ?? code;
};

const standaloneEnding = (detail: Detail) => {
  const summary = ending(detail);
  return summary === null ? null : summary.charAt(0).toUpperCase() + summary.slice(1);
};

const detailLine = (detail: Detail) => {
  const parts = Object.entries(detail)
    .filter(([, value]) => value !== null && value !== "")
    .map(([key, value]) => `${humanize(key).toLowerCase()} ${String(value)}`);
  return parts.length === 0 ? null : parts.join(", ");
};

/** `dependencies` counts who was late; lines written before it say how long the wait was instead. */
const waitedOut = (detail: Detail) => {
  const late = detail["dependencies"];
  if (typeof late !== "number")
    return `after dependency wait timed out${minutes(detail["waitedMs"])}`;
  return late === 1
    ? "without a dependency that was not ready in time"
    : `without ${late} dependencies that were not ready in time`;
};

const access = (before: string, note: string | null = null): Reading => ({
  before,
  after: "",
  glyph: "person",
  tone: "plain",
  note,
});

const member = (d: Detail) => text(d["member"]) ?? "a former member";
const role = (d: Detail) => text(d["role"]) ?? "a role";
const token = (d: Detail) => {
  const id = text(d["tokenId"]);
  return id === null ? "an API token" : `API token …${id.slice(-6)}`;
};

const READINGS: Readonly<Record<HistoryVerbs.Verb, (detail: Detail) => Reading>> = {
  "unit.created": () => ({
    before: "Created",
    after: "",
    glyph: "create",
    tone: "plain",
    note: null,
  }),
  "unit.start": () => ({
    before: "Requested start of",
    beforeLocal: "Requested start",
    after: "",
    glyph: "start",
    tone: "up",
    note: null,
  }),
  "unit.start.now": () => ({
    before: "Requested start of",
    beforeLocal: "Requested start",
    after: "without waiting for dependencies",
    glyph: "start",
    tone: "up",
    note: null,
  }),
  "unit.start.waitTimedOut": (detail) => ({
    before: "Requested start of",
    beforeLocal: "Requested start",
    after: waitedOut(detail),
    glyph: "warn",
    tone: "self",
    note: null,
  }),
  "unit.start.failed": (detail) => ({
    before: "Failed to start",
    after: "",
    glyph: "lost",
    tone: "down",
    note: text(detail["reason"]),
  }),
  "unit.ready.timedOut": (detail) => ({
    before: "Stopped waiting for",
    after: `to become ready${minutes(detail["waitedMs"])}`,
    local: `Stopped waiting for readiness${minutes(detail["waitedMs"])}`,
    glyph: "warn",
    tone: "self",
    note: null,
  }),
  "unit.stop": (detail) => ({
    before: "Requested stop of",
    beforeLocal: "Requested stop",
    after: "",
    glyph: "stop",
    tone: "plain",
    note: detail["reason"] === "Stopped." ? null : text(detail["reason"]),
  }),
  "unit.stopped.outside": () => ({
    before: "Stopped",
    after: "outside alloco",
    glyph: "stop",
    tone: "self",
    note: null,
  }),
  "unit.restarted.outside": () => ({
    before: "Restarted",
    after: "outside alloco",
    glyph: "start",
    tone: "self",
    note: null,
  }),
  "unit.restarted.applied": () => ({
    before: "Restarted",
    after: "after a crash, with saved changes",
    glyph: "recover",
    tone: "self",
    note: null,
  }),
  "unit.stopped.drift": () => ({
    before: "Stopped",
    after: "(started outside alloco)",
    glyph: "stop",
    tone: "self",
    note: null,
  }),
  "unit.halted": (detail) => {
    const crashes = detail["crashes"];
    return {
      before: "Halted",
      after:
        typeof crashes === "number"
          ? `after ${crashes} ${crashes === 1 ? "crash" : "crashes"}`
          : "",
      glyph: "halt",
      tone: "down",
      note: standaloneEnding(detail),
    };
  },
  "unit.exited.unknown": (detail) => {
    const how = ending(detail);
    return {
      before: "Lost track of",
      beforeLocal: "Lost track",
      after: "as it exited",
      glyph: "lost",
      tone: "down",
      note: `Alloco could not determine how it exited${how === null ? "" : ` (${how})`}, so this does not count as a crash.`,
    };
  },
  "unit.stopped.diskLimit": (detail) => ({
    before: "Stopped",
    after: "(disk limit exceeded)",
    glyph: "disk",
    tone: "self",
    note: text(detail["volumes"]),
  }),
  "unit.exec": (detail) => ({
    before: "Ran a command in",
    beforeLocal: "Ran a command",
    after: "",
    glyph: "command",
    tone: "plain",
    note: commandNote(detail),
  }),
  "unit.redeploy": (detail) => {
    const from = text(detail["from"]);
    const to = text(detail["to"]);
    return {
      before: "Requested redeploy of",
      beforeLocal: "Requested redeploy",
      after: detail["changed"] === true ? "on a new image digest" : "on the same image digest",
      glyph: "redeploy",
      tone: "cycle",
      note:
        to === null
          ? null
          : from === null || from === to
            ? digestOf(to)
            : `${digestOf(from)} → ${digestOf(to)}`,
    };
  },
  "project.created": (detail) => ({
    before: `Created project ${text(detail["name"]) ?? ""}`.trim(),
    after: "",
    glyph: "project",
    tone: "plain",
    note: null,
  }),
  "project.renamed": (detail) => {
    const from = text(detail["from"]);
    const to = text(detail["to"]);
    return {
      before: to === null ? "Renamed the project" : `Renamed the project to ${to}`,
      after: "",
      glyph: "project",
      tone: "plain",
      note: from === null ? null : `Was ${from}`,
    };
  },
  "project.deleted": (detail) => ({
    before: `Deleted project ${text(detail["name"]) ?? ""}`.trim(),
    after: "",
    glyph: "delete",
    tone: "plain",
    note: null,
  }),
  "domain.zone.proven": (detail) => ({
    before: `Proved the zone ${text(detail["zone"]) ?? ""}`.trim(),
    after: "",
    glyph: "domain",
    tone: "domain",
    note: text(detail["hostname"]),
  }),
  "domain.zone.revoked": (detail) => ({
    before: `Revoked the zone ${text(detail["zone"]) ?? ""}`.trim(),
    after: "",
    glyph: "delete",
    tone: "plain",
    note: null,
  }),
  "domain.verified.manually": (detail) => ({
    before: `Verified ${text(detail["hostname"]) ?? "a domain"} without proof`,
    after: "",
    glyph: "domain",
    tone: "domain",
    note: text(detail["despite"]),
  }),
  "domain.verified.approved": (detail) => ({
    before: `Verified ${text(detail["hostname"]) ?? "a domain"}`,
    after: "",
    glyph: "domain",
    tone: "domain",
    note: `Approved by node policy${text(detail["approvedDomain"]) === null ? "" : ` for ${text(detail["approvedDomain"])}`}`,
  }),
  "domain.approved.changed": (detail) => ({
    before: "Changed the approved domains",
    after: "",
    glyph: "domain",
    tone: "domain",
    note: detailLine(detail),
  }),
  "domain.settings.changed": (detail) => ({
    before: "Changed the node's domain settings",
    after: "",
    glyph: "domain",
    tone: "domain",
    note: detailLine(detail),
  }),
  "domain.routing.changed": (detail) => ({
    before: `Changed where ${text(detail["hostname"]) ?? "a domain"} sends requests`,
    after: "",
    glyph: "domain",
    tone: "domain",
    note: routingNote(detail),
  }),
  "access.invite.created": (d) => access(`Created an invite for ${role(d)}`, text(d["places"])),
  "access.invite.accepted": (d) => access(`Accepted an invite for ${role(d)}`, text(d["places"])),
  "access.invite.withdrawn": (d) => access(`Withdrew an invite for ${role(d)}`, text(d["places"])),
  "access.member.granted": (d) => access(`Granted ${role(d)} to ${member(d)}`, text(d["places"])),
  "access.member.updated": (d) =>
    access(`Changed ${member(d)}’s role to ${role(d)}`, text(d["places"])),
  "access.member.removed": (d) => access(`Removed ${role(d)} from ${member(d)}`, text(d["places"])),
  "access.role.created": (d) => access(`Created role ${role(d)}`),
  "access.role.updated": (d) => access(`Changed role ${role(d)}`),
  "access.role.deleted": (d) => access(`Deleted role ${role(d)}`),
  "access.token.created": (d) =>
    access(`Created ${token(d)}`, d["expires"] === "never" ? "Never expires" : null),
  "access.token.updated": (d) =>
    access(d["grantsChanged"] === true ? `Changed grants for ${token(d)}` : `Renamed ${token(d)}`),
  "access.token.revoked": (d) => access(`Revoked ${token(d)}`),
  "person.created": () => ({
    before: "Created an account",
    after: "",
    glyph: "person",
    tone: "plain",
    note: null,
  }),
  "person.updated": () => ({
    before: "Updated an account",
    after: "",
    glyph: "person",
    tone: "plain",
    note: null,
  }),
  "person.passwordReset": () => ({
    before: "Reset an account password",
    after: "",
    glyph: "person",
    tone: "plain",
    note: null,
  }),
  "person.signedOut": () => ({
    before: "Signed an account out of all sessions",
    after: "",
    glyph: "person",
    tone: "plain",
    note: null,
  }),
  "system.backup.created": () => ({
    before: "Backed up the alloco database",
    after: "",
    glyph: "backup",
    tone: "plain",
    note: null,
  }),
  "system.backup.deleted": () => ({
    before: "Deleted an alloco database backup",
    after: "",
    glyph: "delete",
    tone: "plain",
    note: null,
  }),
  "system.update.started": (detail) => ({
    before: `Started an update to alloco ${text(detail["version"]) ?? ""}`.trim(),
    after: "",
    glyph: "recover",
    tone: "plain",
    note: null,
  }),
  "system.restore.credentialsRevoked": () => ({
    before: "Revoked every session, API token and invite as the database was restored",
    after: "",
    glyph: "recover",
    tone: "plain",
    note: null,
  }),
  "secret.revealed": (detail) => ({
    before: `Revealed secret ${text(detail["key"]) ?? ""}`.trim(),
    after: "",
    glyph: "person",
    tone: "plain",
    note: null,
  }),
  "volume.export": (detail) => ({
    before: `Exported volume ${text(detail["volume"]) ?? ""}`.trim(),
    after: "",
    glyph: "backup",
    tone: "plain",
    note: null,
  }),
  "volume.import": (detail) => ({
    before: `Imported an archive into volume ${text(detail["volume"]) ?? ""}`.trim(),
    after: "",
    glyph: "backup",
    tone: "plain",
    note: null,
  }),
  "operation.recovered": (detail) => ({
    before: "Resolved a stuck operation",
    after: "",
    glyph: "recover",
    tone: "plain",
    note: text(detail["decision"]),
  }),
};

/** Rows filed by an older or newer node may hold verbs this panel has no reading for. */
const isKnown = (verb: string): verb is HistoryVerbs.Verb => Object.hasOwn(READINGS, verb);

export const KNOWN_VERBS: ReadonlyArray<string> = Object.keys(READINGS);

export const readVerb = (verb: string, detail: Detail): Reading =>
  isKnown(verb)
    ? READINGS[verb](detail)
    : {
        before: humanize(verb),
        after: "",
        glyph: "other",
        tone: "plain",
        note: detailLine(detail),
      };

export const namesServer = (verb: string) => verb.startsWith("unit.") && isKnown(verb);

const GLYPH_TAB: Readonly<Partial<Record<Glyph, ServerTab>>> = {
  halt: "console",
  lost: "console",
  warn: "console",
  disk: "volumes",
  backup: "backups",
};

export const serverTabOf = (reading: Reading): ServerTab =>
  reading.tone === "domain" ? "network" : (GLYPH_TAB[reading.glyph] ?? "overview");

/**
 * What a line about a run that ended adds to its Console link: the run it names, else the moment
 * it was filed, by which the Console finds the run that crashed last before it.
 */
export const runSearchOf = (entry: {
  readonly verb: string;
  readonly detail: Detail;
  readonly at: string;
}) => {
  const run = text(entry.detail["runId"]);
  if (run !== null) return `?${new URLSearchParams({ run }).toString()}`;
  return entry.verb === "unit.halted"
    ? `?${new URLSearchParams({ crashed: entry.at }).toString()}`
    : "";
};
