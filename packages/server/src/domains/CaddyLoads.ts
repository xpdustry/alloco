import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import { CommitCoordinator } from "#store/Commit.ts";
import { KeyRing } from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { Caddy } from "./Caddy.ts";
import * as GatewayConfig from "./CaddyConfig.ts";
import { type CaddyFailure, CaddyError } from "./DomainErrors.ts";
import * as Release from "./GatewayRelease.ts";
import * as GatewaySettings from "./GatewaySettings.ts";
import { scrub, type GatewayStatusStore } from "./GatewayStatus.ts";

/** One config tried on Caddy: running it, refused, or not reached. */
export type Tried =
  | { readonly _tag: "synced"; readonly pushed: boolean }
  | { readonly _tag: "rejected"; readonly error: CaddyFailure; readonly detail: string }
  | { readonly _tag: "failed"; readonly error: CaddyFailure };

/** A refused config that costs the running one something to retry waits this long. */
const REFUSED_RETRY = Duration.minutes(5);

/** The config Caddy ran before a release took its log files, and the hash of that release's step. */
interface Released {
  readonly hash: string;
  readonly config: Redacted.Redacted<string>;
  readonly step: string;
}

/** A saved release as a restart finds it, and the key it is saved under, if any. */
interface Recovered {
  readonly saved: string | null;
  readonly release: Option.Option<Released>;
}

interface CaddyLoadsDependencies {
  readonly installation: string;
  readonly proxyToken: Redacted.Redacted<string>;
  readonly trackLoad: GatewayStatusStore["trackLoad"];
  readonly lastRead: GatewayStatusStore["lastRead"];
  readonly observe: GatewayStatusStore["observe"];
}

export const makeCaddyLoads = Effect.fnUntraced(function* ({
  installation,
  proxyToken,
  trackLoad,
  lastRead,
  observe,
}: CaddyLoadsDependencies) {
  const readDb = yield* ReadDb;
  const keyRing = yield* KeyRing;
  const commits = yield* CommitCoordinator;
  const caddy = yield* Caddy;
  const send = (config: Redacted.Redacted<string>) => trackLoad(caddy.load(config));

  /** The overlaid config Caddy last refused, skipped for `REFUSED_RETRY` or until `resync` clears it. */
  const refusedOverlay = yield* Ref.make<
    Option.Option<{ readonly hash: string; readonly detail: string; readonly at: number }>
  >(Option.none());

  /** The config Caddy refused after its log files were released, under the same rule. */
  const refusedRelease = yield* Ref.make<
    Option.Option<{
      readonly hash: string;
      readonly tried: Extract<Tried, { _tag: "rejected" }>;
      readonly at: number;
    }>
  >(Option.none());

  const forgetRefusals = Effect.andThen(
    Ref.set(refusedOverlay, Option.none()),
    Ref.set(refusedRelease, Option.none()),
  );

  const releaseAad = {
    table: "installation",
    rowId: installation,
    scope: "node",
    keyName: "gateway-release",
  };

  const keyOf = (release: Option.Option<Released>) =>
    Option.getOrNull(Option.map(release, (was) => `${was.hash} ${was.step}`));

  /**
   * Recovers the release a previous run saved. Its config carries that run's proxy token, which
   * this one no longer accepts: the token is swapped for this run's before it is ever loaded back.
   * What cannot be read is dropped, and the next pass deletes it.
   */
  const recovered = yield* readDb.read(GatewaySettings.readRelease).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<Recovered>({ saved: null, release: Option.none() }),
        onSome: (stored) =>
          Effect.map(keyRing.open(releaseAad, stored.sealed), (sealed): Recovered => {
            const config = GatewayConfig.withProxyToken(Redacted.value(sealed), proxyToken);
            return {
              saved: `${stored.hash} ${stored.step}`,
              release: Option.some<Released>({
                hash: GatewayConfig.hashOf(config) ?? stored.hash,
                config: Redacted.make(config),
                step: stored.step,
              }),
            };
          }),
      }),
    ),
    Effect.catch((error) =>
      Effect.as(Effect.logWarning("gateway log release not recovered", error), {
        saved: "unreadable",
        release: Option.none(),
      } satisfies Recovered),
    ),
  );

  /**
   * Kept from before a release's `step` is sent for as long as Caddy may run that step: a lost
   * reply leaves it unknown whether it does. Saved, as Caddy keeps running the step when alloco
   * stops before putting the logs back.
   */
  const released = yield* Ref.make(recovered.release);

  /** The key of the release saved on disk, which lags `released` while saving it fails. */
  const saved = yield* Ref.make<string | null>(recovered.saved);

  /** Saves `next` before it stands: a release's step is not sent unless the config to undo it is kept. */
  const setReleased = Effect.fn("CaddySync.setReleased")(function* (next: Option.Option<Released>) {
    if (keyOf(next) !== (yield* Ref.get(saved))) {
      const stored = Option.isNone(next)
        ? Option.none()
        : Option.some<GatewaySettings.Release>({
            hash: next.value.hash,
            step: next.value.step,
            sealed: yield* keyRing.seal(releaseAad, next.value.config),
          });
      yield* commits.commit(Effect.as(GatewaySettings.writeRelease(stored), { result: undefined }));
      yield* Ref.set(saved, keyOf(next));
    }
    yield* Ref.set(released, next);
  });

  /**
   * Moves `released` back once Caddy is off the step. Saving it is best effort: a release left
   * saved names a step Caddy does not run, which the next pass saves again.
   */
  const dropReleased = (next: Option.Option<Released> = Option.none()) =>
    setReleased(next).pipe(
      Effect.catch((error) =>
        Ref.set(released, next).pipe(
          Effect.andThen(Effect.logWarning("gateway log release not forgotten", error)),
        ),
      ),
    );

  const describe = (error: CaddyFailure) => ({
    _tag: error._tag,
    message: error._tag === "CaddyOffline" ? error.message : error.detail,
  });

  /**
   * Caddy reuses a log file's open writer across a config reload, with the rotation it was opened
   * with, so a changed rotation takes effect only once a load has left the file out. When the config
   * about to be pushed asks another rotation of a file the running one holds, that load is made
   * first, unlogging for as long as the second takes. That load is not saved for a restart to resume,
   * and a refusal of it is not the push's to stop: the config still goes, and the files keep their
   * rotation. If Caddy then refuses the config, the config it ran before is loaded again, even when
   * the reply to the first load was lost or alloco restarted in between.
   */
  const releaseStaleLogs = Effect.fn("CaddySync.releaseStaleLogs")(function* (
    config: GatewayConfig.Rendered,
    secretValues: ReadonlyArray<string>,
  ) {
    const read = yield* lastRead;
    const held = Option.getOrNull(Option.flatMap(read, Option.fromNullishOr));
    if (held === null) return;
    const desired = Redacted.value(config.json);
    const files = GatewayConfig.staleLogFiles(held, desired);
    if (files.length === 0) return;
    const step = GatewayConfig.withoutLogFiles(desired, files);
    // Caddy running an earlier step still has the config from before that one to go back to.
    const prior = yield* Ref.get(released);
    const hash = Option.isSome(prior) ? prior.value.hash : GatewayConfig.hashOf(held);
    const stepHash = GatewayConfig.hashOf(step);
    if (hash === undefined || stepHash === undefined) return;
    const saved = yield* Effect.result(
      setReleased(
        Option.some({
          hash,
          config: Option.isSome(prior) ? prior.value.config : Redacted.make(held),
          step: stepHash,
        }),
      ),
    );
    if (Result.isFailure(saved)) {
      yield* Effect.logWarning("gateway log files not released", { files, detail: saved.failure });
      return;
    }
    const result = yield* send(Redacted.make(step));
    if (Result.isSuccess(result)) {
      yield* Effect.logInfo("gateway log files released to take a new rotation", { files });
      return;
    }
    if (result.failure._tag === "CaddyRejected") yield* dropReleased(prior);
    yield* Effect.logWarning("gateway log files not released", {
      files,
      detail: scrub(describe(result.failure).message, secretValues),
    });
  });

  /**
   * After Caddy refused the config that followed a release, loads the one it ran before, so the
   * gateway is not left without logs. The error is a failure of the pass, not a refusal of the
   * config: the config is tried again, with the files still released, until Caddy takes it.
   */
  const restoreReleased = Effect.fn("CaddySync.restoreReleased")(function* (
    refusal: string,
    secretValues: ReadonlyArray<string>,
  ) {
    const held = yield* Ref.get(released);
    if (Option.isNone(held)) return Result.succeed(undefined);
    const rollback = Release.next(Release.saved(held.value), { _tag: "Refused", at: 0 });
    if (rollback._tag !== "rollback") return Result.succeed(undefined);
    const result = yield* send(held.value.config);
    const after = Result.isSuccess(result)
      ? Release.next(rollback, { _tag: "Restored", at: 0 })
      : yield* Effect.result(observe).pipe(
          Effect.map((seen) =>
            Result.isFailure(seen)
              ? rollback
              : Release.next(rollback, { _tag: "Seen", running: seen.success, at: 0 }),
          ),
        );
    if (Result.isFailure(result) && after._tag !== "clear") {
      const detail = scrub(describe(result.failure).message, secretValues);
      return Result.fail(
        result.failure._tag === "CaddyOffline"
          ? result.failure
          : CaddyError.make({
              operation: "load",
              detail: `Caddy refused the config (${refusal}), and the log files it let go could not be put back: ${detail}`,
            }),
      );
    }
    yield* dropReleased();
    yield* Effect.logWarning("gateway log files put back: Caddy refused the new config", {
      detail: refusal,
    });
    return Result.succeed(undefined);
  });

  /**
   * Forgets a release once Caddy runs anything but its step, and saves that again when an earlier
   * save failed, before any early return: a pass that finds Caddy synced must still retry it.
   */
  const settleReleased = Effect.fn("CaddySync.settleReleased")(function* (running: string | null) {
    const was = yield* Ref.get(released);
    yield* dropReleased(
      Option.filter(
        was,
        (release) =>
          Release.next(Release.saved(release), { _tag: "Seen", running, at: 0 })._tag === "saved",
      ),
    );
  });

  /** Brings Caddy to `config`, unless it already runs it. */
  const tryLoad = Effect.fn("CaddySync.tryLoad")(function* (
    config: GatewayConfig.Rendered,
    running: string | null,
    secretValues: ReadonlyArray<string>,
  ) {
    yield* settleReleased(running);
    if (running === config.hash) return { _tag: "synced", pushed: false } satisfies Tried;
    yield* releaseStaleLogs(config, secretValues);
    const loaded = yield* send(config.json);
    if (Result.isFailure(loaded) && loaded.failure._tag === "CaddyRejected") {
      const detail = scrub(describe(loaded.failure).message, secretValues);
      const restored = yield* restoreReleased(detail, secretValues);
      if (Result.isFailure(restored))
        return { _tag: "failed", error: restored.failure } satisfies Tried;
      return { _tag: "rejected", error: loaded.failure, detail } satisfies Tried;
    }
    // Verify by reading back Caddy's active config even if `/load` failed mid-reply.
    const after = yield* Effect.result(observe);
    if (Result.isSuccess(after) && after.success === config.hash) {
      yield* dropReleased();
      return { _tag: "synced", pushed: true } satisfies Tried;
    }
    const error = Result.isFailure(loaded)
      ? loaded.failure
      : Result.isFailure(after)
        ? after.failure
        : CaddyError.make({
            operation: "load",
            detail: "Caddy answered the load but does not run the config it was sent",
          });
    return { _tag: "failed", error } satisfies Tried;
  });

  /**
   * `tryLoad` for the config without the overlay. Retrying one that needs log files released stops
   * the access log each time, so a refusal of it is remembered.
   */
  const tryBare = Effect.fn("CaddySync.tryBare")(function* (
    config: GatewayConfig.Rendered,
    running: string | null,
    secretValues: ReadonlyArray<string>,
  ) {
    const read = yield* lastRead;
    const held = Option.getOrNull(Option.flatMap(read, Option.fromNullishOr));
    if (
      held === null ||
      GatewayConfig.staleLogFiles(held, Redacted.value(config.json)).length === 0
    ) {
      return yield* tryLoad(config, running, secretValues);
    }
    const now = yield* Clock.currentTimeMillis;
    const last = yield* Ref.get(refusedRelease);
    const before = Option.filter(
      last,
      ({ hash, at }) => hash === config.hash && now - at < Duration.toMillis(REFUSED_RETRY),
    );
    if (Option.isSome(before)) {
      yield* settleReleased(running);
      return before.value.tried;
    }
    const tried: Tried = yield* tryLoad(config, running, secretValues);
    if (tried._tag === "rejected") {
      yield* Ref.set(refusedRelease, Option.some({ hash: config.hash, tried, at: now }));
    }
    return tried;
  });

  /** `tryLoad` for a config with the overlay on top of the running `bare` one. */
  const tryOverlay = Effect.fn("CaddySync.tryOverlay")(function* (
    config: GatewayConfig.Rendered,
    bare: string,
    secretValues: ReadonlyArray<string>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const last = yield* Ref.get(refusedOverlay);
    const before = Option.filter(
      last,
      ({ hash, at }) => hash === config.hash && now - at < Duration.toMillis(REFUSED_RETRY),
    );
    if (Option.isSome(before)) {
      return { _tag: "skipped", detail: before.value.detail } as const;
    }
    const tried: Tried = yield* tryLoad(config, bare, secretValues);
    if (tried._tag === "rejected") {
      yield* Ref.set(
        refusedOverlay,
        Option.some({ hash: config.hash, detail: tried.detail, at: now }),
      );
    }
    return tried;
  });

  return { describe, settleReleased, tryBare, tryOverlay, forgetRefusals };
});
