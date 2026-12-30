import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { Caddy, type CertificateSeen } from "./Caddy.ts";
import { CaddyError, type CaddyFailure, CaddyOffline, CaddyRejected } from "./DomainErrors.ts";

interface Attempt {
  readonly outcome: "applied" | "unchanged" | "offline" | "rejected";
  readonly config: string;
}

/** Why Caddy answers a load of `config` that way, if it does. */
type Reason = (config: unknown) => string | undefined;

export interface FakeCaddyOptions {
  readonly offline?: boolean;
  /** The config Caddy already runs when Alloco starts, as a Caddy that outlived Alloco's last run. */
  readonly running?: string;
  readonly rejectWhen?: Reason;
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const CLIENT_TIMEOUT = Duration.seconds(30);

const hang = (operation: string) => {
  const cause = `no answer in ${Duration.format(CLIENT_TIMEOUT)}`;
  return Effect.andThen(Effect.sleep(CLIENT_TIMEOUT), CaddyOffline.make({ operation, cause }));
};

const make = Effect.fn("FakeCaddy.make")(function* (options: FakeCaddyOptions) {
  let running = options.running;
  let autosaved: string | undefined;
  let offline = options.offline === true;
  let unresponsive = false;
  let deafToLoads = false;
  let rejects = options.rejectWhen;
  let fails: Reason | undefined;
  let loses: Reason | undefined;
  let duringRead: Effect.Effect<void> = Effect.void;
  let hasBans = true;
  let attempts = 0;
  let reads = 0;
  let restarts = 0;
  const applied: Array<unknown> = [];
  const issued = new Map<string, CertificateSeen>();
  const answered = yield* Queue.unbounded<Attempt>();
  const started = yield* Queue.unbounded<void>();
  const gate = yield* Latch.make(true);

  const decide = (json: string): readonly [Attempt["outcome"], CaddyFailure?] => {
    const operation = "load";
    if (offline) return ["offline", CaddyOffline.make({ operation, cause: "offline" })];
    const parsed = Option.getOrUndefined(parseJson(json));
    const failure = fails?.(parsed);
    if (failure !== undefined) {
      return ["rejected", CaddyError.make({ operation, status: 500, detail: failure })];
    }
    const refusal = parsed === undefined ? "invalid JSON" : rejects?.(parsed);
    if (refusal !== undefined) {
      return ["rejected", CaddyRejected.make({ operation, status: 400, detail: refusal })];
    }
    if (running === json) return ["unchanged"];
    running = json;
    autosaved = json;
    applied.push(parsed);
    const lost = loses?.(parsed);
    return lost === undefined
      ? ["applied"]
      : ["offline", CaddyOffline.make({ operation, cause: lost })];
  };

  const caddy = Caddy.of({
    load: Effect.fn("FakeCaddy.load")(function* (secret: Redacted.Redacted<string>) {
      yield* TxScope.assertOutsideWriteTx("Caddy.load");
      attempts += 1;
      if (unresponsive || deafToLoads) return yield* hang("load");
      const config = Redacted.value(secret);
      const [outcome, failure] = decide(config);
      yield* Queue.offer(started, undefined);
      yield* gate.await;
      yield* Queue.offer(answered, { outcome, config });
      if (failure !== undefined) return yield* failure;
    }),
    running: Effect.gen(function* () {
      yield* TxScope.assertOutsideWriteTx("Caddy.read");
      if (unresponsive) return yield* hang("read");
      if (offline) return yield* CaddyOffline.make({ operation: "read", cause: "offline" });
      reads += 1;
      const config = Option.map(Option.fromNullishOr(running), Redacted.make);
      const hook = duringRead;
      duringRead = Effect.void;
      yield* hook;
      return config;
    }),
    hasBans: Effect.sync(() => hasBans),
    certificate: Effect.fn("FakeCaddy.certificate")(function* (identifier: string) {
      const now = yield* Clock.currentTimeMillis;
      const seen = issued.get(identifier);
      if (unresponsive || seen === undefined) return { state: "pending" };
      if (seen.state !== "active") return seen;
      if (running?.includes(`"${identifier}"`) !== true) return { state: "pending" };
      return seen.notAfter > now
        ? seen
        : { state: "failed", reason: "the certificate served has expired" };
    }),
  });

  const restartWith = (config: () => string | undefined) =>
    Effect.sync(() => {
      restarts += 1;
      unresponsive = false;
      deafToLoads = false;
      running = config();
    });

  const control = {
    /** Applied configs in order, without the reloads that changed nothing. */
    applied: Effect.sync((): ReadonlyArray<unknown> => [...applied]),
    attempts: Effect.sync(() => attempts),
    reads: Effect.sync(() => reads),
    restarts: Effect.sync(() => restarts),
    nextAttempt: Queue.take(answered),
    /** Waits for the next `load` to apply its config, before it answers. */
    nextStart: Queue.take(started),
    setOffline: (value: boolean) => Effect.sync(() => void (offline = value)),
    /** Has the admin socket accept calls and never answer, until a restart. */
    setUnresponsive: (value: boolean) => Effect.sync(() => void (unresponsive = value)),
    /** Like `setUnresponsive`, but reads still answer. */
    setDeafToLoads: (value: boolean) => Effect.sync(() => void (deafToLoads = value)),
    /** Restarts Caddy without the config it saved. */
    restart: restartWith(() => undefined),
    /** Restarts Caddy with `--resume`: it runs the last config it saved. */
    resume: restartWith(() => autosaved),
    /** Overwrites the running config, as a person would through the admin API. */
    tamper: (config: string) => Effect.sync(() => void (running = config)),
    rejectWhen: (reason: Reason | undefined) => Effect.sync(() => void (rejects = reason)),
    failWhen: (reason: Reason | undefined) => Effect.sync(() => void (fails = reason)),
    /** Applies matching loads, then loses the answer. */
    loseReplyWhen: (reason: Reason | undefined) => Effect.sync(() => void (loses = reason)),
    /** Whether the CrowdSec module has had an answer. */
    setBans: (value: boolean) => Effect.sync(() => void (hasBans = value)),
    /** Holds the answers of loads already applied until `release`. */
    hold: Effect.andThen(gate.close, Queue.clear(started)),
    release: Effect.asVoid(gate.open),
    /** Runs `effect` once, after the next read took the config and before Alloco hears of it. */
    duringRead: (effect: Effect.Effect<void>) => Effect.sync(() => void (duringRead = effect)),
    issue: (identifier: string, notAfter: number) =>
      Effect.sync(
        () =>
          void issued.set(identifier, { state: "active", notAfter, issuer: "CN=Fake Caddy CA" }),
      ),
    failIssuance: (identifier: string, reason: string) =>
      Effect.sync(() => void issued.set(identifier, { state: "failed", reason })),
  };
  return { caddy, control };
});

export class FakeCaddyControl extends Context.Service<
  FakeCaddyControl,
  Effect.Success<ReturnType<typeof make>>["control"]
>()("alloco/domains/FakeCaddyControl") {}

/** An in-memory Caddy that a test can restart, hang, take offline or have refuse a config. */
export const layer = (options: FakeCaddyOptions = {}) =>
  Layer.effectContext(
    Effect.map(make(options), ({ caddy, control }) =>
      Context.make(Caddy, caddy).pipe(Context.add(FakeCaddyControl, control)),
    ),
  );

/** The value at `path` inside parsed JSON; array items by index. */
export const at = (value: unknown, ...path: ReadonlyArray<string | number>): unknown =>
  Arr.reduce(path, value, (current, key) => {
    if (typeof key === "number") return Arr.isArray(current) ? current[key] : undefined;
    return Predicate.isReadonlyObject(current)
      ? Object.entries(current).find(([name]) => name === key)?.[1]
      : undefined;
  });

export const listOf = (value: unknown): ReadonlyArray<unknown> => (Arr.isArray(value) ? value : []);

/** The routes of a config that Caddy took. */
export const routesOf = (config: unknown) =>
  listOf(at(config, "apps", "http", "servers", "alloco", "routes"));
