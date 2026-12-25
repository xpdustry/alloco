/**
 * Raises `volume_near_full` before a volume runs out: a full one fails its servers' writes, or
 * stops them where only the soft limit holds.
 *
 * Volumes are measured outside any transaction, one at a time. The alert is raised once and stays
 * as it is while open, so a volume that keeps filling does not count up or notify again. It ends
 * only well below where it started, so one that hovers there does not flap.
 */
import { Access, Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Alerts from "#ops/AlertService.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { type Query, ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import type { StoreFailure } from "#store/StoreErrors.ts";

const EVERY = Duration.minutes(5);
/** So one volume whose disk hangs cannot keep the others from being checked. */
const MEASURE_TIMEOUT = Duration.minutes(2);
const RAISE_AT = 0.9;
const CLEAR_BELOW = 0.85;

const KIND = "volume_near_full";

/** An operation on the volume `v`, such as a restore, may have emptied it for now. */
const unlocked = (sql: Query) => sql`
  NOT EXISTS (SELECT 1 FROM operation_lock k WHERE k.resource_key = 'vol:' || v.id)
`;

const WatchedRow = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  project_id: Ids.ProjectId,
  open: Schema.Int,
});
type Watched = typeof WatchedRow.Type;

interface Shape {
  /** Measures every volume once, raising and ending alerts. */
  readonly pass: Effect.Effect<void, StoreFailure>;
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class VolumeWatch extends Context.Service<VolumeWatch, Shape>()(
  "alloco/units/VolumeWatch",
) {}

const make = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const volumes = yield* Volumes;

  const watched = readDb.read(
    ReadSql.use((sql) =>
      sql`
        SELECT v.id, v.name, v.project_id, EXISTS (
          SELECT 1 FROM alert a
          WHERE a.kind = ${KIND} AND a.subject = 'volume:' || v.id
            AND a.resolved_at IS NULL
        ) AS open
        FROM volume v
        JOIN project p ON p.id = v.project_id AND p.deleted_at IS NULL
        JOIN volume_allocation l ON l.volume_id = v.id AND l.released_at IS NULL
        WHERE v.deleted_at IS NULL AND ${unlocked(sql)}
        ORDER BY v.id
      `.pipe(Rows.all(WatchedRow)),
    ),
  );

  /** Files the alert as `near` says, unless the volume is no longer the one that was measured. */
  const settle = Effect.fn("VolumeWatch.settle")(function* (
    volume: Watched,
    capBytes: number,
    near: boolean,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const subject = `volume:${volume.id}`;
    yield* commits.commit(
      Effect.gen(function* () {
        const sql = yield* ReadSql;
        const same = yield* sql`
          SELECT 1 FROM volume v
          WHERE v.id = ${volume.id} AND v.deleted_at IS NULL AND v.cap_bytes = ${capBytes}
            AND ${unlocked(sql)}
        `.values;
        if (same.length === 0) return { result: undefined, events: [] };
        if (!near) {
          return { result: undefined, events: yield* Alerts.resolve(KIND, subject, at) };
        }
        const raised = yield* Alerts.raise({
          kind: KIND,
          severity: "warning",
          scope: Access.projectScope(volume.project_id),
          subject,
          summary: `The volume ${volume.name} is close to its disk or file limit.`,
          detail: { volume: volume.name },
          at,
        });
        return { result: undefined, events: [raised] };
      }),
    );
  });

  const check = Effect.fnUntraced(function* (volume: Watched) {
    const usage = yield* volumes.measureUsage(volume.id);
    // A walk cut short counted only part of the volume, which says nothing about how full it is.
    if (usage.unmeasured !== undefined) return;
    const part = Math.max(
      usage.bytesUsed / usage.capBytes,
      usage.inodesUsed / inodeCapOf(usage.capBytes),
    );
    if (volume.open === 0 ? part >= RAISE_AT : part < CLEAR_BELOW) {
      yield* settle(volume, usage.capBytes, volume.open === 0);
    }
  });

  const pass: Shape["pass"] = Effect.gen(function* () {
    const all = yield* watched;
    yield* Effect.forEach(
      all,
      (volume) =>
        // One volume that cannot be read must not hide the others.
        check(volume).pipe(
          Effect.timeout(MEASURE_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.logWarning("volume fullness check failed", cause).pipe(
              Effect.annotateLogs({ volume: volume.id }),
            ),
          ),
        ),
      { concurrency: 1, discard: true },
    );
  }).pipe(Effect.withSpan("VolumeWatch.pass"));

  const start: Shape["start"] = pass.pipe(
    Effect.catchCause((cause) => Effect.logWarning("volume fullness pass failed", cause)),
    Effect.andThen(Effect.sleep(EVERY)),
    Loops.forever,
    Background.forkScoped,
    Effect.asVoid,
  );

  return VolumeWatch.of({ pass, start });
});

export const layer = Layer.effect(VolumeWatch, make);
