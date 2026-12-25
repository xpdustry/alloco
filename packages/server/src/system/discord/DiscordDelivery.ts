/**
 * Keep each Discord webhook in sync with its organisation's alerts and optional server
 * activity. Compare alert rows with `discord_message` at boot, shortly after an alert or
 * history change and every 30 seconds. Alert creation never waits for Discord.
 *
 * - Post new messages only for open, unacknowledged problems. Edit the same message on
 *   repeats, acknowledgement and resolution. A message deleted in Discord stays deleted
 *   until the problem recurs.
 * - Only a new problem message can ping users or roles. Group more than `SUMMARY_AT` new
 *   problems in a single summary when possible.
 * - Record delivery after Discord responds. A crash in between can cause a duplicate.
 * - Serialise sends and tests per webhook. Discard results if the webhook URL changed.
 * - Respect Discord's 429 delay. Back off other failures for up to an hour between attempts.
 *   Skip changes older than a day, counting from the later of the change and URL update.
 *   A 401, 403 or 404 disables delivery and updates the integration without raising an alert.
 */
import { Access, Alerts, Gateway, type HistoryVerbs, Ids, IdSuffix } from "@alloco/contract";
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
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { SqlError } from "effect/sql";

import { Authorizer, type RunFailure } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { parse } from "#catalog/DiscordUrls.ts";
import { fetchIntegration, StoredPings } from "#catalog/IntegrationService.ts";
import * as GatewaySettings from "#domains/GatewaySettings.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Invalid, NotFound } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Messages from "./DiscordMessages.ts";
import {
  Discord,
  type DiscordError,
  MAX_WAIT,
  type Payload,
  type Webhook,
} from "./DiscordWebhook.ts";

/**
 * More new problems than this in one pass become one summary. Five is what a person reads as
 * separate cards before a channel turns into a wall, and about what Discord lets one webhook send
 * in a couple of seconds before it answers 429.
 */
const SUMMARY_AT = 5;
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
  "unit.stopped.outside": ["runs", "stopped"],
  "unit.stopped.diskLimit": ["runs", "stopped"],
  "unit.redeploy": ["deploys", "redeploy requested"],
} as const satisfies Partial<
  Readonly<Record<HistoryVerbs.Verb, readonly ["runs" | "deploys", Messages.Activity["verb"]]>>
>;

type NotificationVerb = keyof typeof VERBS;

const isNotificationVerb = (verb: string): verb is NotificationVerb => Object.hasOwn(VERBS, verb);

interface Shape {
  /** Runs passes until the scope closes. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
  /** One pass, now. */
  readonly pass: Effect.Effect<void>;
  /** Sends a test message; one that goes through uses a stopped webhook again. */
  readonly test: (
    principal: Principal,
    org: Ids.OrgId,
    id: Ids.IntegrationId,
  ) => Effect.Effect<Gateway.Integration, RunFailure<NotFound | Invalid>>;
}

export class DiscordDelivery extends Context.Service<DiscordDelivery, Shape>()(
  "alloco/system/DiscordDelivery",
) {}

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
  known: Schema.Literals([0, 1]),
  message_id: Schema.NullOr(Schema.String),
  sharing: Schema.Int,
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
 * The organisation's alerts, with what `hook` last sent of each: the new open ones and those its
 * message no longer shows as they are, or those the message `sharing` shows.
 */
const problems = (hook: HookRow, sharing?: string) =>
  ReadSql.use((sql) =>
    sql`
      SELECT a.id, a.kind, a.severity, a.summary, a.occurrences, a.raised_at,
        ${sql.literal(STATE_OF)} AS state,
        max(a.last_raised_at, coalesce(a.acknowledged_at, 0), coalesce(a.resolved_at, 0))
          AS changed_at,
        coalesce(a.resolved_at, a.acknowledged_at) AS calm_at,
        u.id AS unit_id, u.name AS unit, p.id AS project_id, p.name AS project,
        m.alert_id IS NOT NULL AS known, m.message_id,
        (SELECT count(*) FROM discord_message s
          WHERE s.integration_id = ${hook.id} AND s.message_id = m.message_id) AS sharing
      FROM alert a
      LEFT JOIN unit u ON u.id = CASE WHEN a.scope GLOB 'unit:*' THEN substr(a.scope, 6) END
      LEFT JOIN project p ON p.id = coalesce(
        u.project_id, CASE WHEN a.scope GLOB 'project:*' THEN substr(a.scope, 9) END
      )
      LEFT JOIN discord_message m ON m.integration_id = ${hook.id} AND m.alert_id = a.id
      WHERE (a.scope = ${Access.orgScope(hook.organisation_id)}
          OR p.organisation_id = ${hook.organisation_id})
        AND ${
          sharing === undefined
            ? sql`(
              (m.alert_id IS NULL AND a.resolved_at IS NULL AND a.acknowledged_at IS NULL)
              OR (m.alert_id IS NOT NULL AND (m.sent_occurrences <> a.occurrences
                OR m.sent_state <> ${sql.literal(STATE_OF)}))
            )`
            : sql`m.message_id = ${sharing}`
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

/** What a pass does about some problems: post them, edit their message, or only remember them. */
type Step =
  | { readonly _tag: "post"; readonly rows: ReadonlyArray<ProblemRow> }
  | { readonly _tag: "edit"; readonly messageId: string; readonly rows: ReadonlyArray<ProblemRow> }
  | { readonly _tag: "settle"; readonly rows: ReadonlyArray<ProblemRow> };

/**
 * What to do about `rows`, the pending problems of a webhook whose URL was saved at `since`.
 * `oneByOne` after Discord refused a summary: its problems are then posted alone.
 */
const plan = (
  rows: ReadonlyArray<ProblemRow>,
  now: number,
  since: number,
  oneByOne: boolean,
): ReadonlyArray<Step> => {
  const late = Arr.filter(rows, (row) => Math.max(row.changed_at, since) < now - DAY);
  const timely = Arr.filter(rows, (row) => !late.includes(row));
  // A row is pending once its problem changed. Without a message (deleted in Discord, or given
  // up), only a problem raised again, still open, gets a new one.
  const fresh = Arr.filter(timely, (row) => row.message_id === null && row.state === "open");
  const settled = [
    ...late,
    ...Arr.filter(
      timely,
      (row) => row.known === 1 && row.message_id === null && row.state !== "open",
    ),
  ];
  const edits = Arr.groupBy(
    Arr.filter(timely, (row) => row.message_id !== null),
    (row) => row.message_id ?? "",
  );
  const posts: ReadonlyArray<Step> =
    fresh.length > SUMMARY_AT && !oneByOne
      ? [{ _tag: "post", rows: fresh }]
      : Arr.map(fresh, (row) => ({ _tag: "post", rows: [row] }));
  return [
    ...(settled.length === 0 ? [] : [{ _tag: "settle", rows: settled } as const]),
    ...posts,
    ...Object.entries(edits).map(([messageId, group]): Step => ({
      _tag: "edit",
      messageId,
      rows: group,
    })),
  ];
};

const pingsOf = (hook: HookRow): Messages.Pings => ({
  users: hook.discord_ping_users,
  roles: hook.discord_ping_roles,
});

/** How `hook`'s messages show problems, linked to the panel at `panel` when it has a name. */
const renderer = (panel: string | null, hook: HookRow) => {
  const linkOf = (path: string) => (panel === null ? null : `https://${panel}${path}`);
  const orgLink = linkOf(`/o/${IdSuffix.linkCodeOf(hook.organisation_id)}`);
  const problemOf = (row: ProblemRow): Messages.Problem => ({
    kind: row.kind,
    severity: row.severity,
    state: row.state,
    summary: row.summary,
    occurrences: row.occurrences,
    raisedAt: row.raised_at,
    calmAt: row.calm_at,
    unit: row.unit,
    project: row.project,
    link:
      row.unit_id !== null
        ? linkOf(`/servers/${IdSuffix.linkCodeOf(row.unit_id)}`)
        : row.project_id !== null
          ? linkOf(`/projects/${IdSuffix.linkCodeOf(row.project_id)}`)
          : orgLink,
  });
  return (rows: ReadonlyArray<ProblemRow>, first: boolean): Payload => {
    const [only] = rows;
    return rows.length === 1 && only !== undefined
      ? Messages.problemMessage(problemOf(only), pingsOf(hook), first)
      : Messages.summaryMessage(rows.map(problemOf), orgLink, pingsOf(hook), first);
  };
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
  /** URLs whose last summary Discord refused: their new problems go out one by one. */
  const oneByOne = new Set<Ids.SecretVersionId>();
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

  /** Remembers what the message `messageId` now shows of each of `rows`. */
  const remember =
    (hook: HookRow, rows: ReadonlyArray<ProblemRow>) =>
    (messageId: string | null): Saving =>
      Effect.forEach(
        rows,
        (row) =>
          WriteSql.use(
            (sql) => sql`
              INSERT INTO discord_message
                (integration_id, alert_id, message_id, sent_state, sent_occurrences)
              SELECT i.id, a.id, ${messageId}, ${row.state}, ${row.occurrences}
              FROM alert a JOIN integration i ON i.id = ${hook.id} WHERE a.id = ${row.id}
              ON CONFLICT (integration_id, alert_id) DO UPDATE SET
                message_id = excluded.message_id, sent_state = excluded.sent_state,
                sent_occurrences = excluded.sent_occurrences
            `,
          ),
        { concurrency: 1, discard: true },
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
    render: (rows: ReadonlyArray<ProblemRow>, first: boolean) => Payload,
  ) {
    const split = oneByOne.has(hook.credential);
    const steps = plan(rows, now, hook.since, split);
    let sends = 0;
    for (const step of steps) {
      if (step._tag === "settle") {
        if (!(yield* record(hook, null, remember(hook, step.rows)(null)))) return false;
        continue;
      }
      if (sends++ >= PER_PASS) return false;
      // A summary is edited whole: it shows the problems that did not change too.
      const shown =
        step._tag === "edit" && Arr.some(step.rows, (row) => row.sharing > 1)
          ? yield* readDb.read(problems(hook, step.messageId))
          : step.rows;
      if (shown.length === 0) continue;
      const save = remember(hook, shown);
      const target = yield* open;
      // A refused summary loses nothing: its problems go out one by one on the next pass.
      const refusedSummary =
        step._tag === "post" && shown.length > 1
          ? Effect.sync(() => void oneByOne.add(hook.credential))
          : save(null);
      const go =
        step._tag === "post"
          ? yield* deliver(hook, discord.post(target, render(shown, true)), save, refusedSummary)
          : yield* deliver(
              hook,
              discord.edit(target, step.messageId, render(shown, false)),
              () => save(step.messageId),
              save(null),
            );
      if (!go) return false;
    }
    // Only once they all went out: a full pass or a 429 before that leaves the rest one by one.
    if (split) oneByOne.delete(hook.credential);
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
      let webhook: Webhook | undefined;
      const open = Effect.suspend(() =>
        webhook === undefined
          ? Effect.map(webhookOf(hook.credential), (opened) => (webhook = opened))
          : Effect.succeed(webhook),
      );
      const sent = yield* sendProblems(hook, rows, now, open, renderer(panel, hook));
      if (sent && verbs.length > 0) yield* sendActivity(hook, entries, top, open);
    });

  const pass: Shape["pass"] = Effect.gen(function* () {
    const all = yield* readDb.read(hooksWhere((sql) => sql`i.kind = 'discord'`));
    const live = new Set(all.map((hook) => hook.credential));
    for (const key of backoff.keys()) if (!live.has(key)) backoff.delete(key);
    for (const key of oneByOne) if (!live.has(key)) oneByOne.delete(key);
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

  const wakes = yield* Queue.sliding<void>(1);
  const wake = Effect.asVoid(Queue.offer(wakes, undefined));

  /** Until the next pass: a wake, a webhook's wait running out, or the tick. */
  const untilNext = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const waits = [...backoff.values()].flatMap(({ until }) => (until > now ? [until - now] : []));
    const sleep = Math.max(1000, Math.min(Duration.toMillis(TICK), ...waits));
    yield* Effect.raceFirst(
      Effect.andThen(Queue.take(wakes), Effect.sleep(QUIET)),
      Effect.sleep(Duration.millis(sleep)),
    );
    yield* Queue.clear(wakes);
  });

  const start: Shape["start"] = Effect.gen(function* () {
    yield* pass.pipe(Effect.andThen(untilNext), Loops.forever, Background.forkScoped);
    // An overflowing subscription ends; waking covers what it dropped, and it subscribes again.
    const listen = Effect.scoped(
      Effect.flatMap(bus.subscribe({}), (signals) =>
        Queue.take(signals).pipe(
          Effect.flatMap((signal) => (stirs(signal) ? wake : Effect.void)),
          Loops.forever,
        ),
      ),
    ).pipe(Effect.ignoreCause);
    yield* listen.pipe(Loops.forever, Background.forkScoped);
  });

  const test: Shape["test"] = Effect.fn("DiscordDelivery.test")(function* (principal, org, id) {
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

  return DiscordDelivery.of({ start, pass, test });
});

export const layer = Layer.effect(DiscordDelivery, make);
