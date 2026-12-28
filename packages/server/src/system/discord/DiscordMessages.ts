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
const QUIET = { allowed_mentions: { parse: [] } } as const;

/** Discord's own red, yellow, green and grey, readable on its light and dark themes. */
const ACCENT = { critical: 0xda373c, warning: 0xf0b232, resolved: 0x23a55a, calm: 0x80848e };

/** At most this many lines in a list, and this many characters: Discord takes 4,000 a message. */
export const LIST_MAX = 15;
const LIST_TEXT = 3_000;

export type ShownState = "open" | "acknowledged" | "resolved";

export interface Problem {
  readonly kind: Alerts.AlertKind;
  readonly severity: Alerts.AlertSeverity;
  readonly state: ShownState;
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
  dependency_ready_timeout: "Started without its dependencies",
  // Node and personal alerts never go to an organisation's webhook.
  master_key_not_backed_up: "Master key not backed up",
  token_expiring: "API token expiring",
  token_expired: "API token expired",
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

/**
 * What a problem's message is sent with, `components` aside. Discord notifies once, when the
 * message is posted, never when it is edited; an edit still names whom it pinged while the problem
 * is open, or Discord would take the highlight away before they saw it. One that pings is never
 * silent, however mild the problem.
 */
const problemEnvelope = (pings: Pings, open: boolean, first: boolean, quiet: boolean) => {
  const pinging = open && mentionsOf(pings) !== "";
  return {
    ...flagsOf(first, quiet && !pinging),
    ...(pinging
      ? { allowed_mentions: { parse: [], users: pings.users, roles: pings.roles } }
      : QUIET),
  };
};

/** Above the card: whom it is for, if anyone. */
const pingLine = (pings: Pings) => {
  const mentions = mentionsOf(pings);
  return mentions === "" ? [] : [text(mentions)];
};

const iconOf = (problem: Problem) =>
  problem.state === "resolved"
    ? "✅"
    : problem.state === "acknowledged"
      ? "👀"
      : problem.severity === "critical"
        ? "🔴"
        : "🟡";

const accentOf = (problem: Problem) =>
  problem.state === "resolved"
    ? ACCENT.resolved
    : problem.state === "acknowledged"
      ? ACCENT.calm
      : ACCENT[problem.severity];

/** Where a problem is, labelled for its own message or bare for a summary's line. */
const placeOf = (problem: Problem, labelled = true) =>
  [
    problem.unit === null ? [] : [`${labelled ? "**Server** " : ""}${plain(problem.unit)}`],
    problem.project === null ? [] : [`${labelled ? "**Project** " : ""}${plain(problem.project)}`],
  ].flat();

const linkOf = (link: string | null, label: string) =>
  link === null ? [] : [`[${label}](${link})`];

const calmLine = (problem: Problem) => {
  if (problem.state === "open" || problem.calmAt === null) return [];
  return [
    `-# ${problem.state === "resolved" ? "Resolved" : "Acknowledged"} ${when(problem.calmAt)}`,
  ];
};

/** One problem, as its message shows it now: loud while open, calm once seen or over. */
export const problemMessage = (problem: Problem, pings: Pings, first: boolean): Payload => {
  const state = problem.state === "open" ? "" : ` · ${problem.state}`;
  const title = `### ${iconOf(problem)} ${KINDS[problem.kind]}${state}`;
  const facts = [
    ...placeOf(problem),
    `**Since** ${when(problem.raisedAt)}`,
    ...(problem.occurrences > 1 ? [`**${problem.occurrences} times**`] : []),
  ];
  return {
    ...problemEnvelope(pings, problem.state === "open", first, problem.severity === "warning"),
    components: [
      ...pingLine(pings),
      container(accentOf(problem), [
        text([title, plain(problem.summary), ...calmLine(problem)].join("\n")),
        { type: 14, divider: true, spacing: 1 },
        text([facts.join(" · "), ...linkOf(problem.link, "Open in alloco")].join("\n")),
      ]),
    ],
  };
};

const flagsOf = (first: boolean, quiet: boolean) =>
  first ? { flags: IS_COMPONENTS_V2 | (quiet ? SUPPRESS_NOTIFICATIONS : 0) } : {};

/** As many `lines` as fit `LIST_MAX` and `LIST_TEXT`, then how many more there are. */
const listed = (lines: ReadonlyArray<string>) => {
  let length = 0;
  const fits = lines.findIndex((line, index) => {
    length += line.length + 1;
    return index >= LIST_MAX - 1 || length > LIST_TEXT;
  });
  return fits === -1 || (fits === lines.length - 1 && length <= LIST_TEXT)
    ? lines
    : [...lines.slice(0, fits), `…and ${lines.length - fits} more.`];
};

/** Many problems at once, summed up in one message that follows each of them. */
export const summaryMessage = (
  problems: ReadonlyArray<Problem>,
  link: string | null,
  pings: Pings,
  first: boolean,
): Payload => {
  const open = problems.filter((problem) => problem.state === "open");
  const critical = open.some((problem) => problem.severity === "critical");
  const lines = problems.map((problem) => {
    const line = [KINDS[problem.kind], ...placeOf(problem, false)].join(" · ");
    return `${iconOf(problem)} ${problem.state === "open" ? line : `~~${line}~~`}`;
  });
  const title =
    open.length === 0
      ? `### ✅ ${problems.length} problems, none open now`
      : `### ${critical ? "🔴" : "🟡"} ${problems.length} problems at once, ${open.length} open`;
  return {
    ...problemEnvelope(pings, open.length > 0, first, !critical),
    components: [
      ...pingLine(pings),
      container(open.length === 0 ? ACCENT.resolved : critical ? ACCENT.critical : ACCENT.warning, [
        text(title),
        text(listed(lines).join("\n")),
        ...(link === null ? [] : [text(`[Open alloco](${link})`)]),
      ]),
    ],
  };
};

const ACTIVITY_ICONS: Readonly<Record<Activity["verb"], string>> = {
  starting: "▶️",
  stopping: "⏹️",
  stopped: "⏹️",
  deployed: "🚀",
};

/** Starts, stops and deploys, in the order they happened. Never notifies. */
export const activityMessage = (entries: ReadonlyArray<Activity>): Payload => ({
  ...flagsOf(true, true),
  ...QUIET,
  components: [
    container(ACCENT.calm, [
      text(
        listed(
          entries.map(
            (entry) =>
              `${ACTIVITY_ICONS[entry.verb]} **${plain(entry.unit)}** ${entry.verb} · ${plain(entry.project)} ${when(entry.at)}`,
          ),
        ).join("\n"),
      ),
    ]),
  ],
});

/** Names whom problems ping, so a wrong ID shows as unknown in the channel, and pings nobody. */
export const testMessage = (org: string, pings: Pings, at: number): Payload => ({
  ...flagsOf(true, true),
  ...QUIET,
  components: [
    container(ACCENT.resolved, [
      text(
        `### ✅ alloco can post here\nProblems in **${plain(org)}** will show up in this channel, one message each, updated as they change.${mentionsOf(pings) === "" ? "" : `\nNew ones ping ${mentionsOf(pings)}; this test does not.`}\n-# Test sent ${when(at)}`,
      ),
    ]),
  ],
});
