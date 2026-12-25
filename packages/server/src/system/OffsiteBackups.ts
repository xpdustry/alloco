/**
 * Copies the node's verified `alloco.db` backups to the bucket its settings name. It runs beside
 * the local backups and only reads them, so a bucket that is down never delays or fails one.
 */
import { System as Wire } from "@alloco/contract";
import { resourceChanged } from "@alloco/core/events/EventDrafts.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

import type { Destination } from "#backups/store/BackupDestination.ts";
import { BackupStore } from "#backups/store/BackupStore.ts";
import { BackupStoreError } from "#backups/store/BackupStoreErrors.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { installationId, ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Secrets } from "#store/Secrets.ts";
import { Conflict } from "#store/StoreErrors.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { encode as encodeManifest, Manifest, newestFirst, wireOf } from "./BackupManifests.ts";
import { NodeSettings } from "./NodeSettings.ts";
import * as OffsiteCopies from "./OffsiteCopies.ts";
import * as OffsiteTarget from "./OffsiteTarget.ts";
import { SystemBackupFailed } from "./SystemErrors.ts";

const CHECK_EVERY = Duration.hours(1);
const HELD_RECHECK = Duration.minutes(1);
const TEST_TIMEOUT = Duration.seconds(45);
const KINDS = Wire.SystemBackupKind.literals;

/** `installation.offsite_backups_json`: what the last pass over the current destination found. */
export const State = Schema.Struct({
  checkedAt: Schema.Int,
  copies: Schema.Int,
  newest: Schema.NullOr(Manifest),
  problem: Schema.NullOr(Schema.Struct({ since: Schema.Int, detail: Schema.String })),
});
export type State = typeof State.Type;

const encodeState = Schema.encodeEffect(Schema.fromJsonString(State));
const StateRow = Schema.Struct({ state: Schema.NullOr(Schema.fromJsonString(State)) });

const readState = ReadSql.use((sql) =>
  sql`SELECT offsite_backups_json AS state FROM installation WHERE singleton = 1`.pipe(
    Rows.one(StateRow),
    Effect.map(({ state }) => state),
  ),
);

/** The newest `keep` of each kind. */
const newestOf = (manifests: ReadonlyArray<Manifest>, keep: number) =>
  Arr.flatMap(KINDS, (kind) =>
    Arr.take(
      Arr.sort(
        Arr.filter(manifests, (manifest) => manifest.kind === kind),
        newestFirst,
      ),
      keep,
    ),
  );

const SHOWN = new Set(["BackupStoreError", "BackupDestinationInvalid", "BackupCorrupt"]);

const detailOf = (error: { readonly _tag: string; readonly message: string }) =>
  SHOWN.has(error._tag)
    ? error.message
    : "The upload could not be completed. Check the node logs for details.";

export interface Options {
  readonly local: Destination;
  readonly manifests: Effect.Effect<ReadonlyArray<Manifest>, SystemBackupFailed>;
  readonly keeping: Effect.Effect<number>;
  readonly held: Effect.Effect<boolean>;
}

export const make = Effect.fn("OffsiteBackups.make")(function* (options: Options) {
  const store = yield* BackupStore;
  const settings = yield* NodeSettings;
  const secrets = yield* Secrets;
  const readDb = yield* ReadDb;
  const commits = yield* CommitCoordinator;
  const installation = yield* installationId;
  const wakes = yield* Queue.sliding<void>(1);
  const target = Effect.map(settings.current, ({ systemBackupS3 }) => systemBackupS3);

  const copiesIn = (destination: Destination) =>
    OffsiteCopies.read(destination).pipe(Effect.provideService(BackupStore, store));

  const open = Effect.fnUntraced(function* (to: OffsiteTarget.Target) {
    const secret = yield* secrets.decryptVersion(to.secret);
    return OffsiteTarget.destinationOf(to, OffsiteTarget.folderOf(to.prefix, installation), secret);
  });

  const upload = Effect.fn("OffsiteBackups.upload")(function* (
    destination: Destination,
    manifest: Manifest,
  ) {
    const body = store.get(options.local, manifest.object);
    const key = OffsiteCopies.databaseKey(manifest.id);
    const written = yield* store.put(destination, key, body, manifest.sha256);
    yield* store.verify(destination, key, written).pipe(
      Effect.catchTags({
        BackupNotFound: () =>
          BackupStoreError.make({
            operation: "verify",
            key,
            detail: "the bucket does not have the object it just accepted",
          }),
      }),
    );
    const text = yield* Effect.orDie(encodeManifest({ ...manifest, object: key }));
    yield* store.put(
      destination,
      OffsiteCopies.manifestKey(manifest.id),
      new TextEncoder().encode(text),
    );
  });

  const removeAll = (destination: Destination, keys: ReadonlyArray<string>) =>
    Effect.forEach(keys, (key) => store.remove(destination, key), {
      concurrency: 1,
      discard: true,
    });

  const pass = Effect.fn("OffsiteBackups.pass")(function* (to: OffsiteTarget.Target) {
    const destination = yield* open(to);
    const { copies, strays } = yield* copiesIn(destination);
    const uploaded = new Set<string>(Arr.map(copies, ({ id }) => id));
    const manifests = yield* options.manifests;
    const keep = yield* options.keeping;
    const local = Arr.filter(manifests, ({ id }) => !uploaded.has(id));
    const kept = newestOf([...copies, ...local], keep);
    const missing = Arr.sort(
      Arr.filter(kept, ({ id }) => !uploaded.has(id)),
      newestFirst,
    );
    const lost = new Set<string>();
    yield* Effect.forEach(
      missing,
      (manifest) =>
        upload(destination, manifest).pipe(
          Effect.catchTags({
            // Pruned or deleted on the node since it was listed.
            BackupNotFound: () => Effect.sync(() => lost.add(manifest.id)),
          }),
        ),
      { concurrency: 1, discard: true },
    );
    // Counts only what is in the bucket, so a backup that was not uploaded never replaces a copy.
    const present = Arr.sort(
      newestOf([...copies, ...Arr.filter(missing, ({ id }) => !lost.has(id))], keep),
      newestFirst,
    );
    const keptIds = new Set<string>(Arr.map(present, ({ id }) => id));
    yield* removeAll(destination, [
      ...Arr.flatMap(copies, ({ id }) =>
        keptIds.has(id) ? [] : [OffsiteCopies.databaseKey(id), OffsiteCopies.manifestKey(id)],
      ),
      ...Arr.filter(strays, (key) => !Arr.some(missing, ({ id }) => key.startsWith(id))),
    ]);
    yield* store.sweepStaging(destination, OffsiteCopies.isCopyKey).pipe(Effect.ignore);
    return { copies: present.length, newest: Option.getOrNull(Arr.head(present)) };
  });

  const record = Effect.fnUntraced(function* (to: OffsiteTarget.Target, state: State) {
    const json = yield* Effect.orDie(encodeState(state));
    yield* commits.commit(
      Effect.gen(function* () {
        // The destination changed during the pass: this says nothing about the new one.
        const current = yield* target;
        if (!Equal.equals(current, to)) return { result: undefined };
        const sql = yield* WriteSql;
        yield* sql`UPDATE installation SET offsite_backups_json = ${json} WHERE singleton = 1`;
        return {
          result: undefined,
          events: [
            resourceChanged({
              scope: "node",
              resourceId: null,
              revision: null,
              kind: "node_health",
              now: state.checkedAt,
            }),
          ],
        };
      }),
    );
  });

  /** One pass over the bucket. A failure is recorded for Node Health, never thrown at a backup. */
  const syncOnce = Effect.gen(function* () {
    const to = yield* target;
    if (to === null) return;
    const outcome = yield* Effect.result(pass(to));
    const checkedAt = yield* Clock.currentTimeMillis;
    if (outcome._tag === "Success") {
      return yield* record(to, { checkedAt, ...outcome.success, problem: null });
    }
    const error = outcome.failure;
    yield* Effect.logWarning("off-site system backup failed", error);
    const before = yield* readDb.read(readState);
    yield* record(to, {
      checkedAt,
      copies: before?.copies ?? 0,
      newest: before?.newest ?? null,
      problem: { since: before?.problem?.since ?? checkedAt, detail: detailOf(error) },
    });
  });

  const wake = Effect.asVoid(Queue.offer(wakes, undefined));

  const schedule = Effect.gen(function* () {
    if (yield* options.held) return yield* Effect.sleep(HELD_RECHECK);
    yield* syncOnce.pipe(
      Effect.catchCause((cause) => Effect.logError("off-site system backup pass failed", cause)),
    );
    yield* Effect.timeoutOption(Queue.take(wakes), CHECK_EVERY);
  }).pipe(Loops.forever, Background.forkScoped, Effect.asVoid);

  const status = Effect.gen(function* () {
    const state = yield* readState;
    const to = yield* target;
    const shown: Wire.OffsiteBackups = {
      destination: to === null ? null : OffsiteTarget.wireOf(to),
      folder: `${OffsiteTarget.folderOf(to?.prefix ?? "", installation)}/`,
      checkedAt: state === null ? null : DateTime.makeUnsafe(state.checkedAt),
      newest: state?.newest == null ? null : wireOf(state.newest),
      copies: state?.copies ?? 0,
      problem:
        state?.problem == null
          ? null
          : { since: DateTime.makeUnsafe(state.problem.since), detail: state.problem.detail },
    };
    return shown;
  });

  const configured = Effect.flatMap(target, (to) =>
    to === null
      ? Effect.fail(
          Conflict.make({
            code: "backup_destination_invalid",
            detail:
              "Off-site database backups are not configured. Set the node setting systemBackupS3 first.",
          }),
        )
      : Effect.orDie(open(to)),
  );

  const list = Effect.gen(function* () {
    const destination = yield* configured;
    const { copies } = yield* copiesIn(destination).pipe(
      Effect.mapError((error) =>
        SystemBackupFailed.make({ detail: detailOf(error), cause: error }),
      ),
    );
    return Arr.map(copies, wireOf);
  });

  /** Goes through each right the uploads need, on an object of its own. */
  const test = Effect.gen(function* () {
    const destination = yield* configured;
    const nonce = yield* Random.nextIntBetween(0, Number.MAX_SAFE_INTEGER);
    const key = `test-${nonce.toString(36)}`;
    const body = new TextEncoder().encode("alloco off-site backup test");
    const attempt = Effect.gen(function* () {
      const written = yield* store.put(destination, key, body);
      yield* Effect.gen(function* () {
        yield* store.verify(destination, key, written);
        yield* Bounded.drain(store.get(destination, key));
        yield* store.list(destination);
      }).pipe(Effect.onError(() => Effect.ignore(store.remove(destination, key))));
      yield* store.remove(destination, key);
    }).pipe(Effect.timeoutOption(TEST_TIMEOUT));
    const outcome = yield* Effect.result(attempt);
    if (outcome._tag === "Failure") return { ok: false, detail: detailOf(outcome.failure) };
    return Option.isNone(outcome.success)
      ? { ok: false, detail: `The bucket did not answer within ${Duration.format(TEST_TIMEOUT)}.` }
      : { ok: true, detail: null };
  }).pipe(
    Effect.tap(({ ok }) => (ok ? wake : Effect.void)),
    Effect.map((result): Wire.OffsiteTest => result),
  );

  return { syncOnce, wake, schedule, status, list, test };
});
