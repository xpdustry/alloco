import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

const statements: ReadonlyArray<string> = [
  // What a `discord` integration sends besides problems.
  `ALTER TABLE integration ADD COLUMN discord_runs INTEGER NOT NULL DEFAULT 0
   CHECK (discord_runs IN (0, 1))`,
  `ALTER TABLE integration ADD COLUMN discord_deploys INTEGER NOT NULL DEFAULT 0
   CHECK (discord_deploys IN (0, 1))`,
  // The users and roles a new problem's message pings: JSON arrays of Discord IDs.
  `ALTER TABLE integration ADD COLUMN discord_ping_users TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE integration ADD COLUMN discord_ping_roles TEXT NOT NULL DEFAULT '[]'`,
  // The last history entry it looked at for starts, stops and deploys: none older is ever sent.
  `ALTER TABLE integration ADD COLUMN discord_history_seq INTEGER NOT NULL DEFAULT 0`,
  // Its last delivery: when, and why it failed (NULL when it worked).
  `ALTER TABLE integration ADD COLUMN delivered_at INTEGER`,
  `ALTER TABLE integration ADD COLUMN delivery_error TEXT`,
  // Discord refused the webhook itself: nothing is sent until a new URL or a test that works.
  `ALTER TABLE integration ADD COLUMN delivery_stopped INTEGER NOT NULL DEFAULT 0
   CHECK (delivery_stopped IN (0, 1))`,

  // What each webhook's message about an alert last showed. Discord is brought up to date from
  // these rows and the alert's, so a restart loses nothing. Several alerts share a message when
  // they were summed up in one.
  `CREATE TABLE discord_message (
    integration_id TEXT NOT NULL REFERENCES integration (id) ON DELETE CASCADE,
    alert_id TEXT NOT NULL REFERENCES alert (id) ON DELETE CASCADE,
    -- NULL once the message was deleted in Discord, or never sent because it was too late.
    message_id TEXT,
    sent_state TEXT NOT NULL CHECK (sent_state IN ('open', 'acknowledged', 'resolved')),
    sent_occurrences INTEGER NOT NULL CHECK (sent_occurrences >= 1),
    PRIMARY KEY (integration_id, alert_id)
  ) STRICT`,
  `CREATE INDEX discord_message_alert ON discord_message (alert_id)`,
];

export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), {
    concurrency: 1,
    discard: true,
  });
});
