/**
 * What alloco posts to Discord, as Components v2 messages a webhook no app owns may send: a
 * Container (17) of Text Displays (10) and Separators (14), no buttons, links in the text. Names
 * are people's text: their markdown is escaped, and only the users and roles an integration chose
 * are ever pinged, by the first message about a problem.
 */
import type { Alerts } from "@alloco/contract";

import type { Payload } from "./DiscordWebhook.ts";

const IS_COMPONENTS_V2 = 1 << 15;
const SUPPRESS_NOTIFICATIONS = 1 << 12;
const NOBODY = { parse: [] };

/** Discord's own red, yellow, green and grey, readable on its light and dark themes. */
const ACCENT = { critical: 0xda373c, warning: 0xf0b232, resolved: 0x23a55a, calm: 0x80848e };

/** Lines in one message: Discord takes 4,000 characters, and names may be long. */
export const LIST_MAX = 10;

export interface Problem {
  readonly kind: Alerts.AlertKind;
  readonly severity: Alerts.AlertSeverity;
  readonly state: "open" | "acknowledged" | "resolved";
  readonly summary: string;
  readonly occurrences: number;
  readonly raisedAt: number;
  /** When it was acknowledged or resolved, as `state` says. */
  readonly calmAt: number | null;
  readonly unit: string | null;
  readonly project: string | null;
  /** The panel page it is about, once the node has a public address. */
  readonly link: string | null;
}

export interface Activity {
  /** As history files it: a start or stop asked for, or a stop or deploy that happened. */
  readonly verb: "starting" | "stopping" | "stopped" | "deployed";
  readonly unit: string;
  readonly project: string;
  readonly at: number;
}

/** The Discord users and roles an integration pings. */
export interface Pings {
  readonly users: ReadonlyArray<string>;
  readonly roles: ReadonlyArray<string>;
}

const KINDS: Readonly<Record<Alerts.AlertKind, string>> = {
  crash_loop_halted: "Keeps crashing",
  backup_failed: "Backup failed",
  certificate_failed: "Certificate failed",
  volume_near_full: "Volume nearly full",
  ready_timeout: "Not ready in time",
  deploy_rolled_back: "Deploy rolled back",
  dependency_ready_timeout: "Started without its dependencies",
  // Node and personal alerts never go to an organisation's webhook.
  master_key_not_backed_up: "Master key not backed up",
  token_expiring: "Agent token expiring",
  token_expired: "Agent token expired",
};

/** People's text, shown as written: no markdown, links, mentions, emoji names or line breaks. */
export const plain = (text: string) =>
  text.replace(/\s+/gu, " ").replace(/[\\*_~`|>#[\]()<@:.!+-]/gu, "\\$&");

const when = (millis: number) => `<t:${Math.floor(millis / 1000)}:R>`;
const text = (content: string) => ({ type: 10, content });
const container = (accent: number, components: ReadonlyArray<unknown>) => ({
  type: 17,
  accent_color: accent,
  components,
});

const mentionsOf = (pings: Pings) =>
  [...pings.roles.map((id) => `<@&${id}>`), ...pings.users.map((id) => `<@${id}>`)].join(" ");

const flagsOf = (quiet: boolean) => IS_COMPONENTS_V2 | (quiet ? SUPPRESS_NOTIFICATIONS : 0);

const lookOf = ({ state, severity }: Problem) => {
  if (state === "resolved") return { icon: "✅", accent: ACCENT.resolved };
  if (state === "acknowledged") return { icon: "👀", accent: ACCENT.calm };
  return { icon: severity === "critical" ? "🔴" : "🟡", accent: ACCENT[severity] };
};

/**
 * One problem, as its message shows it now. Discord notifies once, when the message is posted
 * (`first`), never when it is edited. An edit still names whom it pinged while the problem is
 * open, or Discord would take the highlight away before they saw it.
 */
export const problemMessage = (problem: Problem, pings: Pings, first: boolean): Payload => {
  const { state, calmAt, unit, project, link } = problem;
  const { icon, accent } = lookOf(problem);
  const mentions = mentionsOf(pings);
  const pinging = state === "open" && mentions !== "";
  const about = [
    `### ${icon} ${KINDS[problem.kind]}${state === "open" ? "" : ` · ${state}`}`,
    plain(problem.summary),
    ...(calmAt === null
      ? []
      : [`-# ${state === "resolved" ? "Resolved" : "Acknowledged"} ${when(calmAt)}`]),
  ];
  const facts = [
    ...(unit === null ? [] : [`**Server** ${plain(unit)}`]),
    ...(project === null ? [] : [`**Project** ${plain(project)}`]),
    `**Since** ${when(problem.raisedAt)}`,
    ...(problem.occurrences > 1 ? [`**${problem.occurrences} times**`] : []),
  ];
  return {
    ...(first ? { flags: flagsOf(problem.severity === "warning" && !pinging) } : {}),
    allowed_mentions: pinging ? { parse: [], users: pings.users, roles: pings.roles } : NOBODY,
    components: [
      ...(mentions === "" ? [] : [text(mentions)]),
      container(accent, [
        text(about.join("\n")),
        { type: 14, divider: true, spacing: 1 },
        text(`${facts.join(" · ")}${link === null ? "" : `\n[Open in alloco](${link})`}`),
      ]),
    ],
  };
};

/** Problems found together, in one message that follows each of them. The open ones come first. */
export const summaryMessage = (
  problems: ReadonlyArray<Problem>,
  link: string | null,
  pings: Pings,
  first: boolean,
): Payload => {
  const open = problems.filter(({ state }) => state === "open");
  const sorted = [...open, ...problems.filter(({ state }) => state !== "open")];
  const lines = sorted.slice(0, LIST_MAX).map((problem) => {
    const names = [problem.unit, problem.project].flatMap((name) =>
      name === null ? [] : [plain(name)],
    );
    const line = [KINDS[problem.kind], ...names].join(" · ");
    return `${lookOf(problem).icon} ${problem.state === "open" ? line : `~~${line}~~`}`;
  });
  const more = problems.length - lines.length;
  const isCritical = open.some(({ severity }) => severity === "critical");
  const accent = open.length === 0 ? "resolved" : isCritical ? "critical" : "warning";
  const mentions = mentionsOf(pings);
  const pinging = open.length > 0 && mentions !== "";
  return {
    ...(first ? { flags: flagsOf(!isCritical && !pinging) } : {}),
    allowed_mentions: pinging ? { parse: [], users: pings.users, roles: pings.roles } : NOBODY,
    components: [
      ...(mentions === "" ? [] : [text(mentions)]),
      container(ACCENT[accent], [
        text(`### ${problems.length} problems at once, ${open.length} open`),
        text([...lines, ...(more > 0 ? [`…and ${more} more.`] : [])].join("\n")),
        ...(link === null ? [] : [text(`[Open in alloco](${link})`)]),
      ]),
    ],
  };
};

/** A message that notifies and pings nobody. */
const quietMessage = (accent: number, content: string): Payload => ({
  flags: flagsOf(true),
  allowed_mentions: NOBODY,
  components: [container(accent, [text(content)])],
});

const ACTIVITY_ICONS: Readonly<Record<Activity["verb"], string>> = {
  starting: "▶️",
  stopping: "⏹️",
  stopped: "⏹️",
  deployed: "🚀",
};

/** Starts, stops and deploys, in the order they happened. */
export const activityMessage = (entries: ReadonlyArray<Activity>) =>
  quietMessage(
    ACCENT.calm,
    entries
      .map(
        ({ verb, unit, project, at }) =>
          `${ACTIVITY_ICONS[verb]} **${plain(unit)}** ${verb} · ${plain(project)} ${when(at)}`,
      )
      .join("\n"),
  );

/** Names whom problems ping, so a wrong ID shows as unknown in the channel. */
export const testMessage = (org: string, pings: Pings, at: number) => {
  const mentions = mentionsOf(pings);
  return quietMessage(
    ACCENT.resolved,
    [
      "### ✅ alloco can post here",
      `Problems in **${plain(org)}** will show up in this channel, one message each, updated as they change.`,
      ...(mentions === "" ? [] : [`New ones ping ${mentions}; this test does not.`]),
      `-# Test sent ${when(at)}`,
    ].join("\n"),
  );
};
