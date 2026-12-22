/**
 * Warns a token's owner before it expires, and once it has: an API token stops working at its
 * expiry with nothing said, and whatever used it fails then.
 *
 * - `token_expiring` is raised within `WARN_WITHIN` of the expiry, and ends once the token is
 *   extended past that, revoked, or expired.
 * - `token_expired` is raised as the token expires, and stays until its owner resolves it or
 *   revokes the token.
 * - Either is raised once: one resolved by hand comes back only for a new expiry. A token that expired before this was first checked, longer ago than
 *   `WARN_WITHIN`, is left alone: whatever used it has long been told.
 * - A token minted to live no longer than `WARN_WITHIN` warns of nothing: whoever minted it knew.
 *
 * Both are filed on the owner's own account, which only they read. Revoking a token ends its
 * alerts in a trigger (migration 0032), by whichever path.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { SqlClient, type Statement } from "effect/sql";

import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import * as Rows from "#store/Rows.ts";

import * as Alerts from "./Alerts.ts";

const EVERY = Duration.minutes(10);
const WARN_WITHIN = Duration.toMillis(Duration.days(7));

const EXPIRING = "token_expiring";
const EXPIRED = "token_expired";

const WatchedRow = Schema.Struct({
  id: Ids.TokenId,
  person_id: Ids.PersonId,
  name: Schema.String,
  expires_at: Schema.Int,
  /**
   * The expiry the latest `token_expiring` alert named, open or not: one resolved by hand is not
   * raised again until the expiry changes.
   */
  warned_until: Schema.NullOr(Schema.String),
  /** Whether its owner was told it expired, whether or not they resolved that since. */
  expired: Schema.Int,
});
type Watched = typeof WatchedRow.Type;

const day = (millis: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(millis));

/** What an alert keeps of the token: its name and expiry as they were when it was raised. */
const detailOf = (token: Watched) => ({
  token: token.name,
  tokenId: token.id,
  expiresAt: DateTime.formatIso(DateTime.makeUnsafe(token.expires_at)),
});

const summaryOf = (token: Watched, now: number) =>
  token.expires_at > now
    ? `Your API token ${token.name} expires on ${day(token.expires_at)}. Extend it, or mint another and revoke it.`
    : `Your API token ${token.name} expired on ${day(token.expires_at)}. Whatever used it can no longer sign in.`;

/**
 * Live tokens of active people that expire within the warning, or expired within as long, and
 * lived longer than it, among those `which` picks (over `token t`).
 */
const watched = (now: number, which: Statement.Fragment) =>
  SqlClient.SqlClient.use(
    (sql) => sql`
      SELECT t.id, t.person_id, t.name, t.expires_at,
        w.detail_json ->> '$.expiresAt' AS warned_until,
        EXISTS (SELECT 1 FROM alert a
          WHERE a.kind = ${EXPIRED} AND a.subject = 'token:' || t.id) AS expired
      FROM token t
      JOIN person p ON p.id = t.person_id
        AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
      LEFT JOIN alert w ON w.id = (
        SELECT id FROM alert
        WHERE kind = ${EXPIRING} AND subject = 'token:' || t.id
        ORDER BY raised_at DESC, id DESC LIMIT 1
      )
      WHERE ${which} AND t.revoked_at IS NULL AND t.expires_at IS NOT NULL
        AND t.expires_at - t.created_at > ${WARN_WITHIN}
        AND t.expires_at > ${now - WARN_WITHIN} AND t.expires_at <= ${now + WARN_WITHIN}
      ORDER BY t.id
    `,
  ).pipe(Rows.all(WatchedRow));

/** Raises what `token` is due, once: an expiry warning again only for a new expiry. */
const raiseFor = Effect.fn("TokenExpiry.raiseFor")(function* (token: Watched, now: number) {
  const scope = `person:${token.person_id}` as const;
  const subject = `token:${token.id}`;
  const detail = detailOf(token);
  if (token.expires_at > now) {
    if (token.warned_until === detail.expiresAt) return [];
    const raised = yield* Alerts.raise({
      kind: EXPIRING,
      severity: "warning",
      scope,
      subject,
      summary: summaryOf(token, now),
      detail,
      at: now,
    });
    return [raised];
  }
  const ended = yield* Alerts.resolve(EXPIRING, subject, now);
  if (token.expired === 1) return ended;
  const raised = yield* Alerts.raise({
    kind: EXPIRED,
    severity: "critical",
    scope,
    subject,
    summary: summaryOf(token, now),
    detail,
    at: now,
  });
  return [...ended, raised];
});

const SubjectRow = Schema.Struct({ subject: Schema.String });

/**
 * Ends each open expiry warning among `which` (over `alert a`) that its token no longer earns: it
 * was extended, revoked or expired, or its owner is gone.
 */
const settleWarnings = Effect.fn("TokenExpiry.settleWarnings")(function* (
  now: number,
  which: Statement.Fragment,
) {
  const sql = yield* SqlClient.SqlClient;
  const stale = yield* sql`
      SELECT a.subject FROM alert a
      WHERE a.kind = ${EXPIRING} AND a.resolved_at IS NULL AND ${which} AND NOT EXISTS (
        SELECT 1 FROM token t
        JOIN person p ON p.id = t.person_id
          AND p.deactivated_at IS NULL AND p.disabled_at IS NULL
        WHERE a.subject = 'token:' || t.id AND t.revoked_at IS NULL
          AND t.expires_at > ${now} AND t.expires_at <= ${now + WARN_WITHIN}
      )
    `.pipe(Rows.all(SubjectRow));
  const ended = yield* Effect.forEach(
    stale,
    ({ subject }) => Alerts.resolve(EXPIRING, subject, now),
    { concurrency: 1 },
  );
  return Arr.flatten(ended);
});

/** Brings the alerts of the tokens `tokens` and `alerts` pick up to date: the events to publish. */
const settle = Effect.fn("TokenExpiry.settle")(function* (
  now: number,
  tokens: Statement.Fragment,
  alerts: Statement.Fragment,
) {
  const ended = yield* settleWarnings(now, alerts);
  const due = yield* watched(now, tokens);
  const raised = yield* Effect.forEach(due, (token) => raiseFor(token, now), {
    concurrency: 1,
  });
  return [...ended, ...Arr.flatten(raised)];
});

interface Shape {
  /** Checks every token once, raising and ending alerts. */
  readonly pass: Effect.Effect<void, CommitFailure>;
  /**
   * Checks `token` at once, as one whose expiry just changed: extended past the warning, its
   * warning ends; brought into it, one is raised.
   */
  readonly settleToken: (token: Ids.TokenId) => Effect.Effect<void, CommitFailure>;
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class TokenExpiry extends Context.Service<TokenExpiry, Shape>()("alloco/ops/TokenExpiry") {}

const make = Effect.gen(function* () {
  const commits = yield* CommitCoordinator;

  const pass: Shape["pass"] = commits
    .commit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        return { result: undefined, events: yield* settle(now, sql`1 = 1`, sql`1 = 1`) };
      }),
    )
    .pipe(Effect.withSpan("TokenExpiry.pass"));

  const settleToken: Shape["settleToken"] = (token) =>
    commits.commit(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = yield* Clock.currentTimeMillis;
        const events = yield* settle(
          now,
          sql`t.id = ${token}`,
          sql`a.subject = ${`token:${token}`}`,
        );
        return { result: undefined, events };
      }),
    );

  const start: Shape["start"] = pass.pipe(
    Effect.catchCause((cause) => Effect.logWarning("token expiry pass failed", cause)),
    Effect.andThen(Effect.sleep(EVERY)),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return TokenExpiry.of({ pass, settleToken, start });
});

export const layer = Layer.effect(TokenExpiry, make);
