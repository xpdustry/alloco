/**
 * Process-wide lock hierarchy checked on every acquisition. A fiber holding a lock may only
 * acquire locks of strictly higher rank, preventing deadlocks. A keyed lock may hold multiple
 * keys only in strictly ascending key order (`KeyedLock.withKeys`).
 *
 * Forked fibers inherit their parent's held locks. `Background` forks clear them for fibers that
 * outlive the parent's lock scope.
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
  consoleSession: { name: "ConsoleSession.frames", rank: 15 },
  discordWebhook: { name: "DiscordDelivery.webhook", rank: 16 },
  dnsRecords: { name: "DnsRecords.pass", rank: 17 },
  quotaProbe: { name: "QuotaGuard.probing", rank: 18 },
  commit: { name: "CommitCoordinator.commit", rank: 19 },
  ringOpening: { name: "Ring.opening", rank: 20 },
  ringUnit: { name: "Ring.unit", rank: 21 },
  passwordHash: { name: "Credentials.deriving", rank: 22 },
  buildProbe: { name: "BuildKit.probing", rank: 23 },
  diskRoom: { name: "DiskRoom.deciding", rank: 24 },
  dnsZone: { name: "DnsCheck.zone", rank: 25 },
  idCounter: { name: "IdCounter.reserving", rank: 26 },
  containerCreate: { name: "ContainerdEngine.creating", rank: 27 },
  containerTask: { name: "ContainerdEngine.task", rank: 28 },
  networkTopology: { name: "NetworkRuntime.topology", rank: 29 },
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

/** Records `lock` (and optional `key`) as held by `effect`. Logs before dying on rank violation so background fiber defects are visible. */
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
 * Runs `use` with a check on the very same acquisition, even if a later one holds the same key. It
 * passes only until `use` ends, so before the permit is released: a finalizer registered in an
 * outer scope replays the held locks it captured, and a child fiber keeps a copy of them. It also
 * passes only in a fiber that holds the lock, which a detached one does not.
 */
export const lend = <A, E, R>(use: (check: Effect.Effect<void>) => Effect.Effect<A, E, R>) =>
  HeldLocks.use((held) => {
    const entry = held.at(-1);
    if (entry === undefined) return Effect.die("no lock held");
    let live = true;
    const check = Effect.suspend(() =>
      live
        ? HeldLocks.use((current) =>
            current.includes(entry)
              ? Effect.void
              : Effect.die(`no longer holding ${describe(entry)}`),
          )
        : Effect.die(`${describe(entry)} was released`),
    );
    return Effect.ensuring(
      use(check),
      Effect.sync(() => {
        live = false;
      }),
    );
  });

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
