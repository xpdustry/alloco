/**
 * Keep each Discord webhook in sync with its organisation's alerts and optional server
 * activity. Compare alert rows with `discord_message` at boot, shortly after an alert or
 * history change and every 30 seconds. Alert creation never waits for Discord.
 *
 * - Post new messages only for open, unacknowledged problems, and one for all of them when there
 *   are more than five. Edit the same message on repeats, acknowledgement and resolution. A message
 *   deleted in Discord stays deleted until the problem recurs.
 * - Record delivery after Discord responds. A crash in between can cause a duplicate.
 * - Serialise sends and tests per webhook. Discard results if the webhook URL changed.
 * - Respect Discord's 429 delay. Back off other failures for up to an hour between attempts.
 *   Skip changes older than a day, counting from the later of the change and URL update.
 *   A 401, 403 or 404 disables delivery and updates the integration without raising an alert.
 */
import { Access, Alerts, type HistoryVerbs, Ids, IdSuffix } from "@alloco/contract";
import { EventBus, type Signal } from "@alloco/core/events/EventBus.ts";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { parse } from "#catalog/DiscordUrls.ts";
import { fetchIntegration, StoredPings } from "#catalog/Integrations.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
import * as Wakes from "#domains/Wakes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Messages from "./DiscordMessages.ts";
import { Discord, type DiscordError, MAX_WAIT, type Webhook } from "./DiscordWebhook.ts";

/** More new problems than this go out as one summary, with one ping. */
const ALONE_AT_MOST = 5;
/** Sends per webhook per pass: a long backlog goes out over passes, never in one burst. */
const PER_PASS = 10;
const DAY = 24 * 60 * 60 * 1000;
const QUIET = Duration.seconds(2);
const TICK = Duration.seconds(30);
/**
 * What a pass could now find changed: an alert, activity, a webhook saved while problems are open,
 * or events the subscription dropped. Never a metrics sample: one arrives per running server every
 * two seconds, and a pass reads the database.
 */
const stirs = (signal: Signal) =>
  signal._tag === "event"
    ? signal.event.type === "alert.changed" ||
      signal.event.type === "history.appended" ||
      (signal.event.type === "resource.changed" && signal.event.data.kind === "integration")
    : signal._tag === "reset" || signal._tag === "overflow";
const BACKOFF_FIRST = 30_000;
const VERBS = {
  "unit.start": ["runs", "starting"],
  "unit.start.now": ["runs", "starting"],
  "unit.stop": ["runs", "stopping"],
  "unit.stopped.diskLimit": ["runs", "stopped"],
  "unit.deploy": ["deploys", "deployed"],
} as const satisfies Partial<
  Readonly<Record<HistoryVerbs.Verb, readonly ["runs" | "deploys", Messages.Activity["verb"]]>>
>;

type NotificationVerb = keyof typeof VERBS;

const isNotificationVerb = (verb: string): verb is NotificationVerb => Object.hasOwn(VERBS, verb);

const HookRow = Schema.Struct({
  id: Ids.IntegrationId,
  kind: Schema.String,
  organisation_id: Ids.OrgId,
  org_name: Schema.String,
  credential: Ids.SecretVersionId,
  /** When this URL was saved: nothing changed before it counts as late. */
  since: Schema.Int,
  discord_runs: Schema.Literals([0, 1]),
  discord_deploys: Schema.Literals([0, 1]),
  discord_ping_users: StoredPings,
  discord_ping_roles: StoredPings,
  discord_history_seq: Schema.Int,
  delivery_stopped: Schema.Literals([0, 1]),
});
type HookRow = typeof HookRow.Type;

const ProblemRow = Schema.Struct({
  id: Ids.AlertId,
  kind: Alerts.AlertKind,
  severity: Alerts.AlertSeverity,
  state: Schema.Literals(["open", "acknowledged", "resolved"]),
  summary: Schema.String,
  occurrences: Schema.Int,
  raised_at: Schema.Int,
  changed_at: Schema.Int,
  calm_at: Schema.NullOr(Schema.Int),
  unit_id: Schema.NullOr(Ids.UnitId),
  unit: Schema.NullOr(Schema.String),
  project_id: Schema.NullOr(Ids.ProjectId),
  project: Schema.NullOr(Schema.String),
  message_id: Schema.NullOr(Schema.String),
});
type ProblemRow = typeof ProblemRow.Type;

const ActivityRow = Schema.Struct({
  seq: Schema.Int,
  verb: Schema.String,
  at: Schema.Int,
  unit: Schema.String,
  project: Schema.String,
});

const StatusRow = Schema.Struct({
  delivery_error: Schema.NullOr(Schema.String),
  delivery_stopped: Schema.Literals([0, 1]),
  revision: Schema.Int,
});

/** A write that goes with a delivery's record, in its transaction. */
type Saving = Effect.Effect<void, SqlError.SqlError, WriteSql>;

const hooksWhere = (where: (sql: Query) => ReturnType<Query["and"]>) =>
  ReadSql.use((sql) =>
    sql`
      SELECT i.id, i.kind, i.organisation_id, o.name AS org_name,
        i.credential_secret_version_id AS credential, v.created_at AS since,
        i.discord_runs, i.discord_deploys, i.discord_ping_users, i.discord_ping_roles,
        i.discord_history_seq, i.delivery_stopped
      FROM integration i
      JOIN organisation o ON o.id = i.organisation_id
      JOIN secret_version v ON v.id = i.credential_secret_version_id
      WHERE ${where(sql)}
      ORDER BY i.id
    `.pipe(Rows.all(HookRow)),
  );

const STATE_OF = `CASE WHEN a.resolved_at IS NOT NULL THEN 'resolved'
  WHEN a.acknowledged_at IS NOT NULL THEN 'acknowledged' ELSE 'open' END`;

/**
 * The organisation's alerts, with what `hook` last sent of each: the new open ones, and those its
 * message no longer shows as they are, or all that the message `shownBy` shows.
 */
const problems = (hook: HookRow, shownBy?: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT a.id, a.kind, a.severity, a.summary, a.occurrences, a.raised_at,
        ${sql.literal(STATE_OF)} AS state,
        max(a.last_raised_at, coalesce(a.acknowledged_at, 0), coalesce(a.resolved_at, 0))
          AS changed_at,
        coalesce(a.resolved_at, a.acknowledged_at) AS calm_at,
        u.id AS unit_id, u.name AS unit, p.id AS project_id, p.name AS project,
        m.message_id
      FROM alert a
      LEFT JOIN unit u ON u.id = CASE WHEN a.scope GLOB 'unit:*' THEN substr(a.scope, 6) END
      LEFT JOIN project p ON p.id = coalesce(
        u.project_id, CASE WHEN a.scope GLOB 'project:*' THEN substr(a.scope, 9) END
      )
      LEFT JOIN discord_message m ON m.integration_id = ${hook.id} AND m.alert_id = a.id
      WHERE (a.scope = ${Access.orgScope(hook.organisation_id)}
          OR p.organisation_id = ${hook.organisation_id})
        AND ${
          shownBy === undefined
            ? sql`CASE WHEN m.alert_id IS NULL THEN ${sql.literal(STATE_OF)} = 'open'
                ELSE m.sent_occurrences <> a.occurrences OR m.sent_state <> ${sql.literal(STATE_OF)}
              END`
            : sql`m.message_id = ${shownBy}`
        }
      ORDER BY a.raised_at, a.id
    `.pipe(Rows.all(ProblemRow)),
  );

/** The organisation's starts, stops and deploys after `hook`'s cursor, as far as `top`. */
const activity = (hook: HookRow, verbs: ReadonlyArray<string>, top: number, now: number) =>
  ReadSql.use((sql) =>
    sql`
      SELECT h.seq, h.verb, h.at, u.name AS unit, p.name AS project
      FROM history_entry h
      JOIN unit u ON u.id = h.unit_id JOIN project p ON p.id = u.project_id
      WHERE h.seq > ${hook.discord_history_seq} AND h.seq <= ${top}
        AND h.organisation_id = ${hook.organisation_id} AND ${sql.in("h.verb", verbs)}
        AND h.at >= ${now - DAY}
      ORDER BY h.seq LIMIT ${Messages.LIST_MAX}
    `.pipe(Rows.all(ActivityRow)),
  );

const pingsOf = (hook: HookRow): Messages.Pings => ({
  users: hook.discord_ping_users,
  roles: hook.discord_ping_roles,
});

/** The message that shows `rows`, linked to the panel at `panel` once that has a name. */
const messageOf = (
  hook: HookRow,
  rows: ReadonlyArray<ProblemRow>,
  panel: string | null,
  first: boolean,
) => {
  const linkTo = (page: string) => (panel === null ? null : `https://${panel}${page}`);
  const orgLink = linkTo(`/o/${IdSuffix.linkCodeOf(hook.organisation_id)}`);
  const shown = Arr.map(rows, (row): Messages.Problem => {
    let link = orgLink;
    if (row.unit_id !== null) link = linkTo(`/servers/${IdSuffix.linkCodeOf(row.unit_id)}`);
    else if (row.project_id !== null) {
      link = linkTo(`/projects/${IdSuffix.linkCodeOf(row.project_id)}`);
    }
    return {
      kind: row.kind,
      severity: row.severity,
      state: row.state,
      summary: row.summary,
      occurrences: row.occurrences,
      raisedAt: row.raised_at,
      calmAt: row.calm_at,
      unit: row.unit,
      project: row.project,
      link,
    };
  });
  const [only, ...others] = shown;
  return only !== undefined && others.length === 0
    ? Messages.problemMessage(only, pingsOf(hook), first)
    : Messages.summaryMessage(shown, orgLink, pingsOf(hook), first);
};

const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const secrets = yield* Secrets;
  const discord = yield* Discord;
  const authorizer = yield* Authorizer;
  const bus = yield* EventBus;
  /** URLs waiting before their next send, and how many failures in a row made them wait. */
  const backoff = new Map<
    Ids.SecretVersionId,
    { readonly until: number; readonly failures: number }
  >();
  /** One send at a time per webhook, passes and tests alike. */
  const webhooks = Lease.keyed(LockOrder.Locks.discordWebhook);

  const webhookOf = Effect.fn("DiscordDelivery.webhookOf")(function* (
    credential: Ids.SecretVersionId,
  ) {
    const url = yield* Effect.orDie(secrets.decryptVersion(credential));
    const hook = parse(Redacted.value(url));
    return "problem" in hook ? yield* Effect.die("a sealed Discord URL no longer parses") : hook;
  });

  /**
   * Writes `save`, and what a send taught (`outcome`, if any), only while the integration still
   * holds the URL it was sent to; answers whether it did. `stopped` left out keeps it as it was.
   */
  const record = (
    hook: HookRow,
    outcome: { readonly error: string | null; readonly stopped?: boolean } | null,
    save: Saving = Effect.void,
  ) =>
    commits.commit(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const [was] = yield* sql`
          SELECT delivery_error, delivery_stopped, revision FROM integration
          WHERE id = ${hook.id} AND credential_secret_version_id = ${hook.credential}
        `.pipe(Rows.all(StatusRow));
        if (was === undefined) return { result: false, events: [] };
        yield* save;
        if (outcome === null) return { result: true, events: [] };
        const now = yield* Clock.currentTimeMillis;
        const stopped =
          outcome.stopped === undefined ? was.delivery_stopped : outcome.stopped ? 1 : 0;
        yield* sql`
          UPDATE integration SET delivered_at = ${now}, delivery_error = ${outcome.error},
            delivery_stopped = ${stopped}
          WHERE id = ${hook.id}
        `;
        const changed = outcome.error !== was.delivery_error || stopped !== was.delivery_stopped;
        const scope = Access.orgScope(hook.organisation_id);
        return {
          result: true,
          events: changed
            ? [
                resourceChanged({
                  scope,
                  resourceId: hook.id,
                  revision: was.revision,
                  kind: "integration",
                  now,
                }),
              ]
            : [],
        };
      }),
    );

  /** Remembers what the message `messageId` now shows of `rows`. */
  const remember = (
    hook: HookRow,
    rows: ReadonlyArray<ProblemRow>,
    messageId: string | null,
  ): Saving =>
    WriteSql.use((sql) =>
      Effect.forEach(
        rows,
        (row) => sql`
          INSERT INTO discord_message
            (integration_id, alert_id, message_id, sent_state, sent_occurrences)
          SELECT i.id, a.id, ${messageId}, ${row.state}, ${row.occurrences}
          FROM alert a JOIN integration i ON i.id = ${hook.id} WHERE a.id = ${row.id}
          ON CONFLICT (integration_id, alert_id) DO UPDATE SET
            message_id = excluded.message_id, sent_state = excluded.sent_state,
            sent_occurrences = excluded.sent_occurrences
        `,
        { concurrency: 1, discard: true },
      ),
    );

  const waiting = (hook: HookRow, now: number) => (backoff.get(hook.credential)?.until ?? 0) > now;

  /**
   * The one way a message goes to Discord: send it, then write what that taught. Answers whether
   * the webhook may send again in this pass. `given` is what a refused or deleted message leaves.
   */
  const deliver = Effect.fn("DiscordDelivery.deliver")(function* <A>(
    hook: HookRow,
    send: Effect.Effect<A, DiscordError>,
    saved: (sent: A) => Saving,
    given: Saving,
  ) {
    const result = yield* Effect.result(send);
    const now = yield* Clock.currentTimeMillis;
    const key = hook.credential;
    if (result._tag === "Success") {
      backoff.delete(key);
      return yield* record(hook, { error: null, stopped: false }, saved(result.success));
    }
    const error = result.failure;
    switch (error.reason) {
      case "limited":
      case "down": {
        const failures = (backoff.get(key)?.failures ?? 0) + (error.reason === "down" ? 1 : 0);
        const wait =
          error.reason === "limited"
            ? (error.retryAfter ?? BACKOFF_FIRST)
            : Math.min(BACKOFF_FIRST * 2 ** (failures - 1), MAX_WAIT);
        backoff.set(key, { until: now + wait, failures });
        yield* record(hook, { error: error.detail });
        return false;
      }
      case "gone":
        backoff.delete(key);
        yield* record(hook, { error: error.detail, stopped: true });
        return false;
      case "deleted":
        return yield* record(hook, { error: null }, given);
      case "refused":
        return yield* record(hook, { error: error.detail }, given);
    }
  });

  /** Sends what changed in `hook`'s problems; answers whether the webhook may send again. */
  const sendProblems = Effect.fn("DiscordDelivery.sendProblems")(function* (
    hook: HookRow,
    rows: ReadonlyArray<ProblemRow>,
    now: number,
    open: Effect.Effect<Webhook>,
    panel: string | null,
  ) {
    const isLate = (row: ProblemRow) => Math.max(row.changed_at, hook.since) < now - DAY;
    // Without a message (deleted in Discord, or given up), only an open problem gets a new one.
    const isSettled = (row: ProblemRow) =>
      isLate(row) || (row.message_id === null && row.state !== "open");
    const settled = Arr.filter(rows, isSettled);
    const current = Arr.filter(rows, (row) => !isSettled(row));
    // An overdue one stays in its message, which the next change there edits whole.
    const settle = Effect.forEach(settled, (row) => remember(hook, [row], row.message_id), {
      concurrency: 1,
      discard: true,
    });
    if (settled.length > 0 && !(yield* record(hook, null, settle))) return false;
    let sends = 0;
    const post = Effect.fnUntraced(function* (shown: ReadonlyArray<ProblemRow>, given: Saving) {
      if (sends++ >= PER_PASS) return false;
      const target = yield* open;
      const send = discord.post(target, messageOf(hook, shown, panel, true));
      return yield* deliver(hook, send, (id) => remember(hook, shown, id), given);
    });
    const edit = Effect.fnUntraced(function* (messageId: string) {
      if (sends++ >= PER_PASS) return false;
      const target = yield* open;
      // A summary shows the problems that did not change too.
      const shown = yield* readDb.read(problems(hook, messageId));
      const send = discord.edit(target, messageId, messageOf(hook, shown, panel, false));
      const save = (id: string | null) => remember(hook, shown, id);
      return yield* deliver(hook, send, () => save(messageId), save(null));
    });
    const fresh = Arr.filter(current, (row) => row.message_id === null);
    let alone = fresh.length <= ALONE_AT_MOST;
    if (!alone) {
      const refused = Effect.sync(() => {
        alone = true;
      });
      if (!(yield* post(fresh, refused))) return false;
    }
    for (const row of alone ? fresh : []) {
      if (!(yield* post([row], remember(hook, [row], null)))) return false;
    }
    const messageIds = Arr.map(current, (row) => row.message_id);
    for (const messageId of Arr.dedupe(Arr.filter(messageIds, Predicate.isNotNull))) {
      if (!(yield* edit(messageId))) return false;
    }
    return true;
  });

  /** Posts `entries`, the starts, stops and deploys `hook` asked for, and moves its cursor on. */
  const sendActivity = Effect.fn("DiscordDelivery.sendActivity")(function* (
    hook: HookRow,
    entries: ReadonlyArray<typeof ActivityRow.Type>,
    top: number,
    open: Effect.Effect<Webhook>,
  ) {
    const through = entries.length === Messages.LIST_MAX ? (entries.at(-1)?.seq ?? top) : top;
    if (through === hook.discord_history_seq) return;
    const advance = WriteSql.use(
      // Never back: a choice turned on meanwhile moved it past what came before.
      (sql) => sql`
        UPDATE integration SET discord_history_seq = max(discord_history_seq, ${through})
        WHERE id = ${hook.id}
      `,
    );
    if (entries.length === 0) {
      yield* record(hook, null, advance);
      return;
    }
    const message = Messages.activityMessage(
      entries.map((row) => ({
        verb: isNotificationVerb(row.verb) ? VERBS[row.verb][1] : "starting",
        unit: row.unit,
        project: row.project,
        at: row.at,
      })),
    );
    const target = yield* open;
    yield* deliver(hook, discord.post(target, message), () => advance, advance);
  });

  /** `id` as it is now: read under its lock, as it may have changed while waiting for it. */
  const hookNow = (id: Ids.IntegrationId) =>
    Effect.map(readDb.read(hooksWhere((sql) => sql`i.id = ${id}`)), ([hook]) => hook);

  const serve = (panel: string | null, now: number) =>
    Effect.fn("DiscordDelivery.serve")(function* (id: Ids.IntegrationId) {
      const hook = yield* hookNow(id);
      if (hook === undefined || hook.delivery_stopped === 1 || waiting(hook, now)) return;
      const verbs = Record.keys(VERBS).filter((verb) =>
        VERBS[verb][0] === "runs" ? hook.discord_runs === 1 : hook.discord_deploys === 1,
      );
      const { rows, top, entries } = yield* readDb.read(
        Effect.gen(function* () {
          const sql = yield* ReadSql;
          const top = yield* Rows.count(
            sql`SELECT coalesce(max(seq), 0) AS count FROM history_entry`,
          );
          return {
            rows: yield* problems(hook),
            top,
            entries: verbs.length === 0 ? [] : yield* activity(hook, verbs, top, now),
          };
        }),
      );
      // The URL is opened only once there is something to send.
      const open = yield* Effect.cached(webhookOf(hook.credential));
      const sent = yield* sendProblems(hook, rows, now, open, panel);
      if (sent && verbs.length > 0) yield* sendActivity(hook, entries, top, open);
    });

  const pass = Effect.gen(function* () {
    const all = yield* readDb.read(hooksWhere((sql) => sql`i.kind = 'discord'`));
    const live = new Set(all.map((hook) => hook.credential));
    for (const key of backoff.keys()) if (!live.has(key)) backoff.delete(key);
    const active = Arr.filter(all, (hook) => hook.delivery_stopped === 0);
    if (active.length === 0) return;
    const { settings } = yield* readDb.read(GatewaySettings.read);
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      active,
      (hook) =>
        webhooks
          .withKey(hook.id, () => serve(settings.panelHostname, now)(hook.id))
          .pipe(
            // One webhook's defect never stops another's sends: it backs off like a failure.
            Effect.catchCause((cause) =>
              Effect.andThen(
                Effect.sync(() =>
                  backoff.set(hook.credential, { until: now + BACKOFF_FIRST, failures: 1 }),
                ),
                Effect.logWarning("Discord delivery failed", cause),
              ),
            ),
          ),
      { concurrency: 4, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Discord delivery pass failed", cause)),
    Effect.withSpan("DiscordDelivery.pass"),
  );

  const { wake, settled } = yield* Wakes.make;

  /** Runs passes until the scope closes: on each tick, and shortly after a wake. */
  const start = Effect.gen(function* () {
    yield* pass.pipe(
      Effect.andThen(Effect.timeoutOption(settled(QUIET), TICK)),
      Loops.forever,
      Background.forkScoped,
    );
    yield* Wakes.onSignals(bus, stirs, wake);
  });

  /** Sends a test message; one that goes through uses a stopped webhook again. */
  const test = Effect.fn("DiscordDelivery.test")(function* (
    principal: Principal,
    org: Ids.OrgId,
    id: Ids.IntegrationId,
  ) {
    yield* authorizer.authorize(principal, "integration.write", { org });
    const [hook] = yield* readDb.read(
      hooksWhere((sql) => sql.and([sql`i.id = ${id}`, sql`i.organisation_id = ${org}`])),
    );
    if (hook === undefined) return yield* NotFound.make({ resource: id });
    if (hook.kind !== "discord") {
      return yield* Invalid.make({
        code: "invalid_integration",
        detail: "Only Discord integrations send a test.",
      });
    }
    yield* webhooks.withKey(id, () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* hookNow(id);
        // Deleted meanwhile, or waiting as Discord asked: the integration already says so.
        if (current === undefined || waiting(current, now)) return;
        const webhook = yield* webhookOf(current.credential);
        const message = Messages.testMessage(current.org_name, pingsOf(current), now);
        yield* deliver(current, discord.post(webhook, message), () => Effect.void, Effect.void);
      }),
    );
    yield* wake;
    return yield* readDb.read(fetchIntegration(org, id));
  });

  return { start, pass, test };
});

export class DiscordDelivery extends Context.Service<DiscordDelivery>()(
  "alloco/system/DiscordDelivery",
  { make },
) {}

export const layer = Layer.effect(DiscordDelivery, DiscordDelivery.make);
