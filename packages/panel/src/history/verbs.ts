import { Bytes, type HistoryVerbs, Permissions } from "@alloco/contract/pure";

import type { ServerTab } from "../navigation/router.ts";
import { humanize } from "../operations/words.ts";

export type Tone = "up" | "down" | "cycle" | "self" | "domain" | "plain";

export type Glyph =
  | "create"
  | "project"
  | "domain"
  | "command"
  | "console"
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

/** The node settings a `system.settings.changed` entry names, as Node › System labels them. */
const NODE_SETTINGS: Readonly<Record<string, string>> = {
  logLevel: "log level",
  keepSystemBackups: "backups kept",
  nodeName: "node name",
  otlpEndpoint: "OTLP endpoint",
  otlpHeaders: "OTLP headers",
  gatewayCpuMillis: "gateway CPU",
  gatewayMemoryMib: "gateway memory",
};

const count = (value: unknown) => (typeof value === "number" ? value : null);

/** One limit as it was and as it is, or nothing where it did not change. */
const limitLine = (label: string, was: unknown, now: unknown, shown: (value: number) => string) => {
  const from = count(was);
  const to = count(now);
  return from === null || to === null ? [] : [`${label} ${shown(from)} → ${shown(to)}`];
};

/** Sizes as they read everywhere, or in whole MiB where that would show no change. */
const memoryOf = (detail: Detail) => {
  const rounded = (mib: number) => Bytes.format(mib * Bytes.MiB);
  const same =
    rounded(count(detail["wasMemoryMiB"]) ?? 0) === rounded(count(detail["memoryMiB"]) ?? 0);
  return same ? (mib: number) => `${mib} MiB` : rounded;
};

const coresOf = (millis: number) => {
  const cores = millis / 1000;
  return `${cores} ${cores === 1 ? "core" : "cores"}`;
};

/** What an edit of a server changed, a line each; values are never filed, only that they moved. */
const updateNote = (detail: Detail) => {
  const name = text(detail["name"]);
  const wasName = text(detail["wasName"]);
  const revision = count(detail["revision"]);
  const wasRevision = count(detail["wasRevision"]);
  const lines = [
    ...(name === null
      ? []
      : [wasName === null ? `Renamed to ${name}` : `Renamed from ${wasName} to ${name}`]),
    ...limitLine("CPU", detail["wasCpuMillis"], detail["cpuMillis"], coresOf),
    ...limitLine("Memory", detail["wasMemoryMiB"], detail["memoryMiB"], memoryOf(detail)),
    ...limitLine("Processes", detail["wasPidsLimit"], detail["pidsLimit"], String),
    ...(revision === null
      ? []
      : [
          wasRevision === null
            ? `Moved to revision ${revision}`
            : `Moved from revision ${wasRevision} to ${revision}`,
        ]),
    ...(detail["image"] === true
      ? ["Changed its image"]
      : detail["process"] === true
        ? ["Changed its process"]
        : []),
    ...(detail["startOrder"] === true ? ["Changed its start order"] : []),
    ...(detail["mounts"] === true ? ["Changed its mounts"] : []),
  ];
  return lines.length === 0 ? null : lines.join("\n");
};

const said = (
  before: string,
  after: string,
  glyph: Glyph,
  tone: Tone,
  note: string | null = null,
): Reading => ({ before, after, glyph, tone, note });

const access = (before: string, note: string | null = null): Reading => ({
  before,
  after: "",
  glyph: "person",
  tone: "plain",
  note,
});

/** Permission IDs a role entry keeps, space-separated, as their labels: one this panel lacks reads as its ID. */
const permissionsIn = (value: unknown) =>
  (text(value) ?? "")
    .split(" ")
    .filter((id) => id !== "")
    .map((id) => (Permissions.isPermissionId(id) ? Permissions.permissionOf(id).label : id));

/**
 * What a role change gave and took away. Entries written while roles held levels name none, and
 * read as the change alone.
 */
const roleChange = (d: Detail) => {
  const added = permissionsIn(d["added"]);
  const removed = permissionsIn(d["removed"]);
  const parts = [
    ...(added.length === 0 ? [] : [`Added ${added.join(", ")}`]),
    ...(removed.length === 0 ? [] : [`Took away ${removed.join(", ")}`]),
  ];
  return parts.length === 0 ? null : parts.join(". ");
};

const member = (d: Detail) => text(d["member"]) ?? "a former member";
const role = (d: Detail) => text(d["role"]) ?? "a role";
const token = (d: Detail) => {
  const id = text(d["tokenId"]);
  return id === null ? "an API token" : `API token …${id.slice(-6)}`;
};

/**
 * Filed once, as the node took up the one permission: who held it only through several grants
 * together. Holding it matters beyond running commands, as nobody hands out more than they hold.
 */
const execLost = (d: Detail): Reading => {
  const label = `“${Permissions.permissionOf("console.exec").label}”`;
  const people = Number(text(d["count"]) ?? "0");
  const tokens = Number(text(d["tokenCount"]) ?? "0");
  const who = [
    ...(people === 0 ? [] : [people === 1 ? "1 person" : `${people} people`]),
    ...(tokens === 0 ? [] : [tokens === 1 ? "1 API token" : `${tokens} API tokens`]),
  ];
  const holds = people + tokens === 1 ? "holds" : "hold";
  const peopleSaid = text(d["people"]);
  const tokensSaid = text(d["tokens"]);
  return access(
    who.length === 0
      ? "Made running commands in a container one permission"
      : `Made running commands in a container one permission: ${who.join(" and ")} no longer ${holds} it`,
    [
      "Where listed, they can no longer run commands or give a role that holds it.",
      ...(peopleSaid === null ? [] : [`Give these people a role that holds ${label}:`, peopleSaid]),
      // Only a token's owner may change its grants.
      ...(tokensSaid === null
        ? []
        : [`Their owners can add ${label} to these API tokens:`, tokensSaid]),
    ].join("\n"),
  );
};

const CONSOLE_SENT = {
  before: "Sent console commands to",
  beforeLocal: "Sent console commands",
  after: "",
};

const READINGS: Readonly<Record<HistoryVerbs.Verb, (detail: Detail) => Reading>> = {
  "unit.created": () => said("Created", "", "create", "plain"),
  "unit.updated": (detail) => ({
    before: "Changed settings of",
    beforeLocal: "Changed settings",
    after: "",
    glyph: "other",
    tone: "plain",
    note: updateNote(detail),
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
  "unit.start.failed": (detail) =>
    said("Failed to start", "", "lost", "down", text(detail["reason"])),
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
  "unit.stopped.outside": () => said("Stopped", "outside alloco", "stop", "self"),
  "unit.restarted.outside": () => said("Restarted", "outside alloco", "start", "self"),
  "unit.restarted.applied": () =>
    said("Restarted", "after a crash, with saved changes", "recover", "self"),
  "unit.stopped.drift": () => said("Stopped", "(started outside alloco)", "stop", "self"),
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
  "unit.stopped.diskLimit": (detail) =>
    said("Stopped", "(disk limit exceeded)", "disk", "self", text(detail["volumes"])),
  // The node keeps a command's first word, and none for a server whose console is off.
  "unit.console.sent": (detail) => ({
    ...CONSOLE_SENT,
    glyph: "console",
    tone: "plain",
    note: text(detail["command"]),
  }),
  "unit.exec": (detail) => ({
    before: "Ran a command in",
    beforeLocal: "Ran a command",
    after: "",
    glyph: "command",
    tone: "plain",
    note: commandNote(detail),
  }),
  "unit.forward": (detail) => {
    const port = typeof detail["port"] === "number" ? `port ${detail["port"]}` : "a port";
    return {
      before: `Forwarded ${port} of`,
      beforeLocal: `Forwarded ${port}`,
      after: "",
      glyph: "command",
      tone: "plain",
      note: "Through the node, with alloco unit forward",
    };
  },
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
  "project.created": (detail) =>
    said(`Created project ${text(detail["name"]) ?? ""}`.trim(), "", "project", "plain"),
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
  "project.deleted": (detail) =>
    said(`Deleted project ${text(detail["name"]) ?? ""}`.trim(), "", "delete", "plain"),
  "domain.zone.proven": (detail) =>
    said(
      `Proved the zone ${text(detail["zone"]) ?? ""}`.trim(),
      "",
      "domain",
      "domain",
      text(detail["hostname"]),
    ),
  "domain.zone.revoked": (detail) =>
    said(`Revoked the zone ${text(detail["zone"]) ?? ""}`.trim(), "", "delete", "plain"),
  "domain.verified.manually": (detail) =>
    said(
      `Verified ${text(detail["hostname"]) ?? "a domain"} without proof`,
      "",
      "domain",
      "domain",
      text(detail["despite"]),
    ),
  "domain.verified.approved": (detail) =>
    said(
      `Verified ${text(detail["hostname"]) ?? "a domain"}`,
      "",
      "domain",
      "domain",
      `Approved by node policy${text(detail["approvedDomain"]) === null ? "" : ` for ${text(detail["approvedDomain"])}`}`,
    ),
  "domain.approved.changed": (detail) =>
    said("Changed the approved domains", "", "domain", "domain", detailLine(detail)),
  "domain.settings.changed": (detail) =>
    said("Changed the node's domain settings", "", "domain", "domain", detailLine(detail)),
  "domain.routing.changed": (detail) =>
    said(
      `Changed where ${text(detail["hostname"]) ?? "a domain"} sends requests`,
      "",
      "domain",
      "domain",
      routingNote(detail),
    ),
  "access.invite.created": (d) => access(`Created an invite for ${role(d)}`, text(d["places"])),
  "access.invite.accepted": (d) => access(`Accepted an invite for ${role(d)}`, text(d["places"])),
  "access.invite.withdrawn": (d) => access(`Withdrew an invite for ${role(d)}`, text(d["places"])),
  "access.member.granted": (d) => access(`Granted ${role(d)} to ${member(d)}`, text(d["places"])),
  "access.member.updated": (d) =>
    access(`Changed ${member(d)}’s role to ${role(d)}`, text(d["places"])),
  "access.member.removed": (d) => access(`Removed ${role(d)} from ${member(d)}`, text(d["places"])),
  "access.role.created": (d) => {
    const held = permissionsIn(d["permissions"]);
    return access(`Created role ${role(d)}`, held.length === 0 ? null : `Gives ${held.join(", ")}`);
  },
  "access.role.updated": (d) => access(`Changed role ${role(d)}`, roleChange(d)),
  "access.role.deleted": (d) => access(`Deleted role ${role(d)}`),
  // Only the receiving organisation's entry names the source.
  "access.share.created": (d) => {
    const server = text(d["server"]) ?? "a server";
    const source = text(d["sourceOrganisation"]);
    return access(
      source === null
        ? `Shared ${server} with ${text(d["receivingOrganisationId"]) ?? "another organisation"}`
        : `Shared ${server} from ${source} with this organisation`,
    );
  },
  "access.share.revoked": (d) => {
    const server = text(d["server"]) ?? "a server";
    const source = text(d["sourceOrganisation"]);
    return access(
      source === null
        ? `Stopped sharing ${server} with ${text(d["receivingOrganisationId"]) ?? "another organisation"}`
        : `Stopped sharing ${server} from ${source} with this organisation`,
      d["because"] === "server_deleted"
        ? "The server was deleted"
        : d["because"] === "organisation_deleted"
          ? "The other organisation was deleted"
          : null,
    );
  },
  "access.token.created": (d) =>
    access(
      `Created ${token(d)}`,
      d["grants"] === "owner"
        ? "Same as its owner’s account"
        : d["expires"] === "never"
          ? "Never expires"
          : null,
    ),
  "access.token.updated": (d) =>
    access(
      d["grantsChanged"] === true
        ? `Changed grants for ${token(d)}`
        : typeof d["expires"] === "string"
          ? `Changed when ${token(d)} expires`
          : `Renamed ${token(d)}`,
      d["expires"] === "never" ? "Never expires" : null,
    ),
  "access.token.revoked": (d) => access(`Revoked ${token(d)}`),
  "access.exec.lost": execLost,
  "person.created": () => said("Created an account", "", "person", "plain"),
  "person.updated": () => said("Updated an account", "", "person", "plain"),
  "person.passwordReset": () => said("Reset an account password", "", "person", "plain"),
  "person.signedOut": () => said("Signed an account out of all sessions", "", "person", "plain"),
  "person.view.started": (d) => access(`Started viewing as ${member(d)}`),
  "person.view.ended": (d) => access(`Stopped viewing as ${member(d)}`),
  "system.backup.created": () => said("Backed up the alloco database", "", "backup", "plain"),
  "system.backup.deleted": () => said("Deleted an alloco database backup", "", "delete", "plain"),
  "system.update.started": (detail) =>
    said(
      `Started an update to alloco ${text(detail["version"]) ?? ""}`.trim(),
      "",
      "recover",
      "plain",
    ),
  "system.restart.started": () => said("Restarted alloco", "", "restart", "plain"),
  "system.settings.changed": (detail) => {
    const names = (text(detail["settings"]) ?? "")
      .split(",")
      .filter(Boolean)
      .map((name) => NODE_SETTINGS[name] ?? name);
    return said(
      names.length === 0 ? "Changed node settings" : `Changed node settings: ${names.join(", ")}`,
      "",
      "other",
      "plain",
    );
  },
  "system.restore.credentialsRevoked": () =>
    said(
      "Revoked every session, API token and invite as the database was restored",
      "",
      "recover",
      "plain",
    ),
  "secret.revealed": (detail) =>
    said(`Revealed secret ${text(detail["key"]) ?? ""}`.trim(), "", "person", "plain"),
  "volume.export": (detail) =>
    said(`Exported volume ${text(detail["volume"]) ?? ""}`.trim(), "", "backup", "plain"),
  "volume.import": (detail) =>
    said(
      `Imported an archive into volume ${text(detail["volume"]) ?? ""}`.trim(),
      "",
      "backup",
      "plain",
    ),
  "operation.recovered": (detail) =>
    said("Resolved a stuck operation", "", "recover", "plain", text(detail["decision"])),
};

export type Wording = Pick<Reading, "before" | "after" | "beforeLocal" | "local">;

/** How a group of the same entries reads, `count` being "14" or "14+". */
export interface Plural {
  readonly wording: (count: string, detail: Detail) => Wording;
  /** Detail that may differ between the entries of one group; all else is the same. */
  readonly varies?: ReadonlyArray<string>;
  /**
   * The node files one entry for a stretch of these, whoever sent them: a person's group too, and
   * how many entries there are says nothing worth reading.
   */
  readonly stretch?: { readonly gapMs: number };
}

/** The same thing done again: the singular sentence, then how many times. */
export const times = (wording: (detail: Detail) => Wording): Plural => ({
  wording: (count, detail) => {
    const once = wording(detail);
    const after = [`${count} times`, once.after].filter((part) => part !== "").join(" ");
    return { ...once, after };
  },
});

/**
 * Which verbs may group, and how a group of them reads. Only what is repeated without an
 * operation, whose outcome history does not know: failures, operations and changes to people
 * or places stay one line each.
 */
const PLURALS: Readonly<Record<HistoryVerbs.Verb, Plural | null>> = {
  "unit.created": null,
  "unit.updated": null,
  "unit.start": times(() => ({
    before: "Requested start of",
    beforeLocal: "Requested start",
    after: "",
  })),
  "unit.start.now": times(() => ({
    before: "Requested start of",
    beforeLocal: "Requested start",
    after: "without waiting for dependencies",
  })),
  "unit.start.waitTimedOut": null,
  "unit.start.failed": null,
  "unit.ready.timedOut": null,
  "unit.stop": times(() => ({
    before: "Requested stop of",
    beforeLocal: "Requested stop",
    after: "",
  })),
  "unit.stopped.outside": null,
  "unit.restarted.outside": null,
  "unit.restarted.applied": null,
  "unit.stopped.drift": null,
  "unit.halted": null,
  "unit.exited.unknown": null,
  "unit.stopped.diskLimit": null,
  "unit.console.sent": {
    wording: () => CONSOLE_SENT,
    varies: ["command"],
    // The node files the same command again five minutes on at the earliest (`ConsoleSends.ts`).
    stretch: { gapMs: 15 * 60_000 },
  },
  "unit.exec": {
    // Each is its own command: what ran (in each entry's note), where, how long and with what.
    varies: ["program", "args", "workdir", "timeoutMs", "envKeys"],
    wording: (count) => ({
      before: `Ran ${count} commands in`,
      beforeLocal: `Ran ${count} commands`,
      after: "",
    }),
  },
  "unit.forward": times((detail) => {
    const port = typeof detail["port"] === "number" ? `port ${detail["port"]}` : "a port";
    return { before: `Forwarded ${port} of`, beforeLocal: `Forwarded ${port}`, after: "" };
  }),
  "unit.redeploy": null,
  "project.created": null,
  "project.renamed": null,
  "project.deleted": null,
  "domain.zone.proven": null,
  "domain.zone.revoked": null,
  "domain.verified.manually": null,
  "domain.verified.approved": null,
  "domain.approved.changed": null,
  "domain.settings.changed": null,
  "domain.routing.changed": null,
  "access.invite.created": null,
  "access.invite.accepted": null,
  "access.invite.withdrawn": null,
  "access.member.granted": null,
  "access.member.updated": null,
  "access.member.removed": null,
  "access.role.created": null,
  "access.role.updated": null,
  "access.role.deleted": null,
  "access.share.created": null,
  "access.share.revoked": null,
  "access.token.created": null,
  "access.token.updated": null,
  "access.token.revoked": null,
  "access.exec.lost": null,
  "person.created": null,
  "person.updated": null,
  "person.passwordReset": null,
  "person.signedOut": null,
  "person.view.started": null,
  "person.view.ended": null,
  "system.backup.created": null,
  "system.backup.deleted": null,
  "system.update.started": null,
  "system.restart.started": null,
  "system.settings.changed": null,
  "system.restore.credentialsRevoked": null,
  "secret.revealed": times((detail) => ({
    before: `Revealed secret ${text(detail["key"]) ?? ""}`.trim(),
    after: "",
  })),
  "volume.export": null,
  "volume.import": null,
  "operation.recovered": null,
};

/** Rows filed by an older or newer node may hold verbs this panel has no reading for. */
const isKnown = (verb: string): verb is HistoryVerbs.Verb => Object.hasOwn(READINGS, verb);

export const KNOWN_VERBS: ReadonlyArray<string> = Object.keys(READINGS);

export const pluralOf = (verb: string): Plural | null => (isKnown(verb) ? PLURALS[verb] : null);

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
  console: "console",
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
