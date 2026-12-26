/** Deterministic in-memory `Caddy` fake for tests (restarts, dropped replies, hung admin socket, certificates). */
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { Caddy, type CertificateSeen } from "./Caddy.ts";
import { logFilesOf } from "./CaddyConfig.ts";
import { CaddyError, CaddyOffline, CaddyRejected } from "./DomainErrors.ts";

interface Attempt {
  readonly outcome: "applied" | "unchanged" | "offline" | "rejected";
  readonly config: string;
}

type Rejection = (config: unknown) => string | undefined;

interface Shape {
  /** Applied configs in order (identical reloads omitted). */
  readonly applied: Effect.Effect<ReadonlyArray<unknown>>;
  readonly attempts: Effect.Effect<number>;
  readonly reads: Effect.Effect<number>;
  readonly nextAttempt: Effect.Effect<Attempt>;
  /** Waits for the next `load` to apply its config (before replying) while `hold` is active. */
  readonly nextStart: Effect.Effect<void>;
  readonly setOffline: (offline: boolean) => Effect.Effect<void>;
  /** Simulates a hung admin socket timing out after `CLIENT_TIMEOUT` until `restart`. */
  readonly setUnresponsive: (unresponsive: boolean) => Effect.Effect<void>;
  /** Like `setUnresponsive`, but only `load` hangs: reads still answer. */
  readonly setDeafToLoads: (deaf: boolean) => Effect.Effect<void>;
  /** Simulates a container restart without autosave (clears running config). */
  readonly restart: Effect.Effect<void>;
  /** Simulates a container restart with `--resume` (restores the last config it autosaved). */
  readonly resume: Effect.Effect<void>;
  readonly restarts: Effect.Effect<number>;
  /**
   * The log files Caddy holds open and the policy each was opened with, as Caddy's writer pool
   * keeps them: a reload reuses a file's open writer, whatever the new config asks of it, and
   * only a config that no longer names the file closes it.
   */
  readonly openLogs: Effect.Effect<ReadonlyMap<string, string>>;
  /** Overwrites the running config out-of-band, as if Caddy had started with it. */
  readonly tamper: (config: string) => Effect.Effect<void>;
  readonly rejectWhen: (rejection: Rejection | undefined) => Effect.Effect<void>;
  readonly failWhen: (failure: Rejection | undefined) => Effect.Effect<void>;
  /** Applies matching loads, then fails with `CaddyOffline` to simulate a dropped reply. */
  readonly loseReplyWhen: (lose: Rejection | undefined) => Effect.Effect<void>;
  /** Pauses `load` replies after applying the config until `release`. */
  readonly hold: Effect.Effect<void>;
  readonly release: Effect.Effect<void>;
  /** Runs `effect` once, after the next read took the config and before alloco hears of it. */
  readonly duringRead: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  readonly issue: (identifier: string, notAfter: number) => Effect.Effect<void>;
  readonly failIssuance: (identifier: string, reason: string) => Effect.Effect<void>;
}

export class FakeCaddyControl extends Context.Service<FakeCaddyControl, Shape>()(
  "alloco/domains/FakeCaddyControl",
) {}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const CLIENT_TIMEOUT = Duration.seconds(30);

const AdminPersist = Schema.Struct({
  admin: Schema.Struct({
    config: Schema.Struct({ persist: Schema.Boolean }),
  }),
});
const decodePersist = Schema.decodeUnknownOption(AdminPersist);
const persistOf = (config: unknown) =>
  Option.getOrUndefined(Option.map(decodePersist(config), (found) => found.admin.config.persist));
const FAKE_ISSUER = "CN=Fake Caddy CA";

export interface FakeCaddyOptions {
  readonly offline?: boolean;
  /** The config Caddy already runs when alloco starts, as a Caddy that outlived alloco's last run. */
  readonly running?: string;
  readonly rejectWhen?: Rejection;
}

const make = Effect.fn("FakeCaddy.make")(function* (options: FakeCaddyOptions) {
  const running = yield* Ref.make<string | undefined>(options.running);
  const pool = yield* Ref.make<
    ReadonlyMap<string, { readonly policy: string; readonly refs: number }>
  >(new Map());
  const autosaved = yield* Ref.make<string | undefined>(undefined);
  const applied = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const attempts = yield* Ref.make(0);
  const reads = yield* Ref.make(0);
  const readHook = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const restarts = yield* Ref.make(0);
  const offline = yield* Ref.make(options.offline === true);
  const unresponsive = yield* Ref.make(false);
  const deafToLoads = yield* Ref.make(false);
  const rejection = yield* Ref.make<Rejection | undefined>(options.rejectWhen);
  const failure = yield* Ref.make<Rejection | undefined>(undefined);
  const losing = yield* Ref.make<Rejection | undefined>(undefined);
  const issued = yield* Ref.make<ReadonlyMap<string, CertificateSeen>>(new Map());
  const answered = yield* Queue.unbounded<Attempt>();
  const started = yield* Queue.unbounded<void>();
  const gate = yield* Latch.make(true);

  const answer = (outcome: Attempt["outcome"], config: string) =>
    Queue.offer(answered, { outcome, config });

  const hang = (operation: string) =>
    Effect.sleep(CLIENT_TIMEOUT).pipe(
      Effect.andThen(
        CaddyOffline.make({ operation, cause: `no answer in ${Duration.format(CLIENT_TIMEOUT)}` }),
      ),
    );

  /** Caddy opens the new config's writers, then closes the old one's: a file in both stays as it was. */
  const swapLogs = (before: string | undefined, after: string) =>
    Ref.update(pool, (held) => {
      const next = new Map(held);
      for (const [file, policy] of logFilesOf(after)) {
        next.set(file, {
          policy: next.get(file)?.policy ?? policy,
          refs: (next.get(file)?.refs ?? 0) + 1,
        });
      }
      for (const [file] of before === undefined ? [] : logFilesOf(before)) {
        const open = next.get(file);
        if (open === undefined) continue;
        if (open.refs <= 1) next.delete(file);
        else next.set(file, { ...open, refs: open.refs - 1 });
      }
      return next;
    });

  /** Caddy started with `config`: every writer is new. */
  const startLogs = (config: string | undefined) =>
    Ref.set(
      pool,
      new Map(
        (config === undefined ? [] : logFilesOf(config)).map(
          ([file, policy]) => [file, { policy, refs: 1 }] as const,
        ),
      ),
    );

  yield* startLogs(options.running);

  const decide = Effect.fn("FakeCaddy.decide")(function* (config: string) {
    if (yield* Ref.get(offline)) {
      return {
        outcome: "offline" as const,
        error: CaddyOffline.make({ operation: "load", cause: "offline" }),
      };
    }
    const parsed = decodeJson(config);
    const fail = yield* Ref.get(failure);
    const failed = Option.flatMapNullishOr(parsed, (value) => fail?.(value));
    if (Option.isSome(failed)) {
      return {
        outcome: "rejected" as const,
        error: CaddyError.make({ operation: "load", status: 500, detail: failed.value }),
      };
    }
    const refuse = yield* Ref.get(rejection);
    const reason = Option.match(parsed, {
      onNone: () => "invalid JSON",
      onSome: (value) => refuse?.(value),
    });
    if (reason !== undefined) {
      return {
        outcome: "rejected" as const,
        error: CaddyRejected.make({ operation: "load", status: 400, detail: reason }),
      };
    }
    const before = yield* Ref.get(running);
    if (before === config) return { outcome: "unchanged" as const };
    yield* swapLogs(before, config);
    yield* Ref.set(running, config);
    // Caddy autosaves a loaded config unless its `admin.config.persist` is false.
    const persisted = Option.match(parsed, {
      onNone: () => true,
      onSome: (value) => persistOf(value) !== false,
    });
    if (persisted) yield* Ref.set(autosaved, config);
    yield* Ref.update(applied, (all) => [...all, Option.getOrNull(parsed)]);
    const lose = yield* Ref.get(losing);
    const lost = Option.flatMapNullishOr(parsed, (value) => lose?.(value));
    if (Option.isSome(lost)) {
      return {
        outcome: "offline" as const,
        error: CaddyOffline.make({ operation: "load", cause: lost.value }),
      };
    }
    return { outcome: "applied" as const };
  });

  const load = Effect.fn("FakeCaddy.load")(function* (secret: Redacted.Redacted<string>) {
    yield* TxScope.assertOutsideWriteTx("Caddy.load");
    yield* Ref.update(attempts, (n) => n + 1);
    if ((yield* Ref.get(unresponsive)) || (yield* Ref.get(deafToLoads))) return yield* hang("load");
    const config = Redacted.value(secret);
    const decided = yield* decide(config);
    yield* Queue.offer(started, undefined);
    yield* gate.await;
    yield* answer(decided.outcome, config);
    if ("error" in decided) return yield* decided.error;
  });

  const readRunning = Effect.gen(function* () {
    yield* TxScope.assertOutsideWriteTx("Caddy.read");
    if (yield* Ref.get(unresponsive)) return yield* hang("read");
    if (yield* Ref.get(offline)) {
      return yield* CaddyOffline.make({ operation: "read", cause: "offline" });
    }
    yield* Ref.update(reads, (n) => n + 1);
    const config = yield* Ref.get(running);
    yield* Effect.flatten(Ref.getAndSet(readHook, Effect.void));
    return Option.map(Option.fromNullishOr(config), Redacted.make);
  });

  const certificate = Effect.fn("FakeCaddy.certificate")(function* (identifier: string) {
    const config = yield* Ref.get(running);
    if (yield* Ref.get(unresponsive)) return { state: "pending" } as const;
    const routed = config !== undefined && config.includes(`"${identifier}"`);
    const seen = (yield* Ref.get(issued)).get(identifier);
    if (seen === undefined || (!routed && seen.state === "active")) {
      return { state: "pending" } as const;
    }
    const now = yield* Clock.currentTimeMillis;
    if (seen.state === "active" && seen.notAfter <= now) {
      return { state: "failed", reason: "the certificate served has expired" } as const;
    }
    return seen;
  });

  const restartWith = Effect.fn("FakeCaddy.restart")(function* (autosave: boolean) {
    yield* Ref.update(restarts, (n) => n + 1);
    yield* Ref.set(unresponsive, false);
    yield* Ref.set(deafToLoads, false);
    const saved = yield* Ref.get(autosaved);
    yield* Ref.set(running, autosave ? saved : undefined);
    yield* startLogs(autosave ? saved : undefined);
  });

  const control: Shape = {
    applied: Ref.get(applied),
    attempts: Ref.get(attempts),
    reads: Ref.get(reads),
    nextAttempt: Queue.take(answered),
    nextStart: Queue.take(started),
    setOffline: (value) => Ref.set(offline, value),
    setUnresponsive: (value) => Ref.set(unresponsive, value),
    setDeafToLoads: (value) => Ref.set(deafToLoads, value),
    restart: restartWith(false),
    resume: restartWith(true),
    restarts: Ref.get(restarts),
    openLogs: Effect.map(
      Ref.get(pool),
      (held) => new Map([...held].map(([file, { policy }]) => [file, policy])),
    ),
    tamper: (config) => Effect.andThen(Ref.set(running, config), startLogs(config)),
    rejectWhen: (value) => Ref.set(rejection, value),
    failWhen: (value) => Ref.set(failure, value),
    loseReplyWhen: (value) => Ref.set(losing, value),
    hold: Effect.andThen(gate.close, Queue.clear(started)),
    release: Effect.asVoid(gate.open),
    duringRead: (effect) => Ref.set(readHook, effect),
    issue: (identifier, notAfter) =>
      Ref.update(issued, (all) =>
        new Map(all).set(identifier, { state: "active", notAfter, issuer: FAKE_ISSUER }),
      ),
    failIssuance: (identifier, reason) =>
      Ref.update(issued, (all) => new Map(all).set(identifier, { state: "failed", reason })),
  };
  return {
    caddy: Caddy.of({ load, running: readRunning, certificate }),
    control,
  };
});

export const layer = (options: FakeCaddyOptions = {}) =>
  Layer.effectContext(
    Effect.map(make(options), ({ caddy, control }) =>
      Context.make(Caddy, caddy).pipe(Context.add(FakeCaddyControl, control)),
    ),
  );
