/**
 * Warns a token's owner a week before it expires, and again once it has. The token row records the
 * expiry each was raised for, so one resolved by hand stays so. A token made to live no longer than
 * the warning warns of nothing. Changing the expiry ends the first in `Tokens.update`. Revoking the
 * token ends both in a trigger.
 */
import { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CommitCoordinator } from "#store/Commit.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as Alerts from "./Alerts.ts";

const WEEK = Duration.toMillis(Duration.weeks(1));

const DueRow = Schema.Struct({
  id: Ids.TokenId,
  owner: Ids.PersonId,
  name: Schema.String,
  expiresAt: Schema.DateTimeUtcFromMillis,
  isExpired: Schema.BooleanFromBit,
});

const warn = Effect.fnUntraced(function* (token: typeof DueRow.Type, now: number) {
  const sql = yield* WriteSql;
  const { id, name, expiresAt, isExpired } = token;
  const column = sql(isExpired ? "expiry_lapsed_for" : "expiry_warned_for");
  yield* sql`UPDATE token SET ${column} = expires_at WHERE id = ${id}`;
  const subject = `token:${id}`;
  const day = DateTime.formatIsoDateUtc(expiresAt);
  const ended = isExpired ? yield* Alerts.resolve("token_expiring", subject, now) : [];
  const raised = yield* Alerts.raise({
    kind: isExpired ? "token_expired" : "token_expiring",
    severity: isExpired ? "critical" : "warning",
    scope: `person:${token.owner}`,
    subject,
    summary: isExpired
      ? `Your API token ${name} expired on ${day}. Whatever used it can no longer sign in. Create another, and revoke this one to clear this alert.`
      : `Your API token ${name} expires on ${day}. Extend it, or revoke it and create another.`,
    detail: { token: name, tokenId: id, expiresAt: DateTime.formatIso(expiresAt) },
    at: now,
  });
  return [...ended, raised];
});

/** Raises the warnings that are due. */
export const pass = Effect.gen(function* () {
  const sql = yield* WriteSql;
  const now = yield* Clock.currentTimeMillis;
  const due = yield* sql`
    SELECT id, person_id AS owner, name, expires_at AS expiresAt, expires_at <= ${now} AS isExpired
    FROM token
    WHERE revoked_at IS NULL AND expires_at - created_at > ${WEEK}
      AND (expires_at BETWEEN ${now - WEEK} AND ${now + WEEK}
        OR (expires_at <= ${now} AND expiry_warned_for = expires_at))
      AND expires_at IS NOT iif(expires_at <= ${now}, expiry_lapsed_for, expiry_warned_for)
  `.pipe(Rows.all(DueRow));
  const events = yield* Effect.forEach(due, (token) => warn(token, now), { concurrency: 1 });
  return { result: undefined, events: Arr.flatten(events) };
}).pipe(
  (settle) => CommitCoordinator.use((commits) => commits.commit(settle)),
  Effect.withSpan("TokenExpiry.pass"),
);
