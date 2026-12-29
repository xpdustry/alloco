/**
 * The order locks are taken in, checked on every acquisition so none can deadlock: a fiber takes
 * locks of a higher rank than those it holds, and keys of one lock in ascending order. A forked
 * fiber inherits its parent's held locks, unless `Background` forks it.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface Lock {
  readonly name: string;
  readonly rank: number;
}

export const Locks = {
  engineRecovery: { name: "EngineWatcher.recovery", rank: 1 },
  unit: { name: "UnitReconciler.unit", rank: 2 },
  unitLimits: { name: "UnitContainers.limits", rank: 3 },
  volumeStart: { name: "VolumeStartLocks.volume", rank: 4 },
  upload: { name: "Uploads.upload", rank: 5 },
  gatewayRuntime: { name: "GatewayRuntime.changing", rank: 6 },
  gatewayDriver: { name: "GatewayDriver.reconcile", rank: 7 },
  selfUpdate: { name: "SelfUpdate.starting", rank: 8 },
  systemBackup: { name: "SystemBackups.taking", rank: 9 },
  volumeWrites: { name: "VolumeWrites.gate", rank: 10 },
  serialWrites: { name: "VolumeWrites.serial", rank: 11 },
  volumeQuota: { name: "VolumeQuota.volume", rank: 12 },
  consoleAttach: { name: "ConsoleBroker.unit", rank: 13 },
  consoleStdin: { name: "ConsoleBroker.stdin", rank: 14 },
  discordWebhook: { name: "DiscordDelivery.webhook", rank: 15 },
  dnsRecords: { name: "DnsRecords.pass", rank: 16 },
  quotaProbe: { name: "QuotaGuard.probing", rank: 17 },
  commit: { name: "CommitCoordinator.commit", rank: 18 },
  ringOpening: { name: "Ring.opening", rank: 19 },
  ringUnit: { name: "Ring.unit", rank: 20 },
  passwordHash: { name: "Credentials.deriving", rank: 21 },
  buildProbe: { name: "BuildKit.probing", rank: 22 },
  diskRoom: { name: "DiskRoom.deciding", rank: 23 },
  containerCreate: { name: "ContainerdEngine.creating", rank: 24 },
  containerTask: { name: "ContainerdEngine.task", rank: 25 },
  networkTopology: { name: "NetworkRuntime.topology", rank: 26 },
} as const satisfies Record<string, Lock>;

interface Held {
  readonly lock: Lock;
  readonly key: string | undefined;
}

const HeldLocks = Context.Reference<ReadonlyArray<Held>>("alloco/locks/HeldLocks", {
  defaultValue: () => [],
});

const describe = ({ lock, key }: Held) =>
  `${lock.name} (rank ${lock.rank}${key === undefined ? "" : `, key ${key}`})`;

const outOfOrder = (held: Held, next: Held) =>
  held.lock.rank > next.lock.rank ||
  (held.lock.rank === next.lock.rank &&
    !(
      held.lock.name === next.lock.name &&
      held.key !== undefined &&
      next.key !== undefined &&
      held.key < next.key
    ));

/** Records `lock` as held by `effect`. Logs before it dies, so a background fiber's defect shows. */
export const holding =
  (lock: Lock, key?: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    HeldLocks.use((held) => {
      const next: Held = { lock, key };
      const blocking = held.find((entry) => outOfOrder(entry, next));
      if (blocking === undefined) return Effect.provideService(effect, HeldLocks, [...held, next]);
      const violation =
        `lock order violation: taking ${describe(next)} while holding ${describe(blocking)}` +
        ` (held: ${held.map(describe).join(" → ")}); take locks in ascending rank`;
      return Effect.andThen(Effect.logError(violation), Effect.die(violation));
    });

/**
 * Refuses a lock whose name is not a literal: its lease would type-check where any lock's does.
 * Declare it in `Locks`, or `as const`.
 */
export type LiteralName<N extends string> = string extends N
  ? { readonly "a lock's name must be a literal: declare it in Locks, or as const": never }
  : unknown;

/** Fresh in each lease callback. A detached fiber cannot borrow its parent's lifetime. */
declare const lifetime: unique symbol;
export interface Lifetime {
  readonly [lifetime]: true;
}

interface OutlivesLock {
  readonly [lifetime]: false;
}

/**
 * Clears inherited held locks for a background fiber that outlives its spawning scope. Fork such a
 * fiber with `Background` (@alloco/core/fibers/Background.ts), which applies this.
 */
export const detached = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | (R extends Lifetime ? OutlivesLock : never)> =>
  Effect.provideService(effect, HeldLocks, []);

/** Drops the held locks from a captured context, so replaying it later holds none. */
export const forget = <R>(context: Context.Context<R>): Context.Context<Exclude<R, Lifetime>> =>
  Context.omit(HeldLocks)(context);
