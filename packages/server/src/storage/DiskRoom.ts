/**
 * Admission control for node disk space outside volume quotas (backup scratch/archives, restore
 * staging, upload staging, system backups, and soft-quota volume archives).
 *
 * Operations declare their required bytes per path and are admitted only if every touched
 * filesystem stays above the node reserve after accounting for other active claims and unfinished
 * uploads. Claims release automatically when their scope closes or on process restart.
 *
 * The reserve (5% of filesystem size, clamped to 256 MiB–8 GiB) protects SQLite, logs, and
 * containers writing between usage samples when the shared disk fills up.
 */
import { Bytes } from "@alloco/contract";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { HostFsError } from "@alloco/runtime/host/HostErrors.ts";
import type { Storage } from "@alloco/runtime/host/HostResults.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { DEFAULT_VOLUMES_DIR } from "./VolumeRows.ts";

const RESERVE_SHARE = 0.05;
const RESERVE_MIN = 256 * Bytes.MiB;
const RESERVE_MAX = 8 * Bytes.GiB;

export const reserveOf = (totalBytes: number) =>
  Math.min(RESERVE_MAX, Math.max(RESERVE_MIN, Math.ceil(totalBytes * RESERVE_SHARE)));

/**
 * The node's one rule for a low disk, shared by Node Health and `alloco recover doctor`: less is
 * free than the reserve, so alloco refuses its own backups and uploads there.
 */
export const belowReserve = (storage: Pick<Storage, "availableBytes" | "totalBytes">) =>
  storage.availableBytes < reserveOf(storage.totalBytes);

export const uploadsRootOf = (volumesDir: string) => `${volumesDir}/.uploads`;

export class NoDiskRoom extends Schema.TaggedError<NoDiskRoom>()("NoDiskRoom", {
  /** Human-readable operation label (e.g. `"this backup"`). */
  what: Schema.String,
  neededBytes: Schema.Finite,
  /** Space available to admit: `max(0, availableBytes - reserveBytes - heldBytes)`. */
  freeBytes: Schema.Finite,
  availableBytes: Schema.Finite,
  reserveBytes: Schema.Finite,
  /** Bytes claimed by active admissions and unfinished uploads on this filesystem. */
  heldBytes: Schema.Finite,
}) {
  override get message() {
    const held =
      this.heldBytes > 0 ? `, ${Bytes.format(this.heldBytes)} held by other operations` : "";
    const usable =
      this.freeBytes > 0 ? `only ${Bytes.format(this.freeBytes)} is usable` : "none is usable";
    return `Not enough disk space for ${this.what}: it needs ${Bytes.format(this.neededBytes)}, and ${usable} (${Bytes.format(this.availableBytes)} free, ${Bytes.format(this.reserveBytes)} reserved for the host${held}). Free up space on the node and try again.`;
  }

  /**
   * As told to a caller who may not read Node Health: the host's free bytes, its reserve and what
   * other organisations' uploads and backups hold are the node's, not theirs.
   */
  get general() {
    return `Not enough disk space for ${this.what}: it needs ${Bytes.format(this.neededBytes)}, more than the node has room for now. Free up space on the node and try again.`;
  }
}

/** The refusal as told to anyone who may not read Node Health, and of the node's own work. */
export const refusedInGeneral = (refusal: NoDiskRoom) =>
  Conflict.make({ code: "node_disk_full", detail: refusal.general });

/** The refusal as `principal` is told it: in full only to a reader of Node Health. */
export const refusedFor =
  (authorizer: Authorizer["Service"], principal: Principal) => (refusal: NoDiskRoom) =>
    Effect.flatMap(
      authorizer.evaluate(principal, [{ action: "node.health.read", targets: {} }]),
      ({ decisions: [decision] }) =>
        decision?.status === "allow"
          ? Conflict.make({ code: "node_disk_full", detail: refusal.message })
          : refusedInGeneral(refusal),
    );

export interface Claim {
  readonly path: string;
  readonly bytes: number;
}

interface Shape {
  /** Admits `claims` and holds them until the scope closes, or fails without holding any. */
  readonly admit: (
    what: string,
    claims: ReadonlyArray<Claim>,
  ) => Effect.Effect<void, NoDiskRoom | HostFsError, Scope.Scope>;
  /** Checks whether `claims` fit right now without holding a reservation. */
  readonly check: (
    what: string,
    claims: ReadonlyArray<Claim>,
  ) => Effect.Effect<void, NoDiskRoom | HostFsError>;
  /** Bytes a new claim on the volumes filesystem could still take: free space past the reserve and what is held. */
  readonly room: Effect.Effect<number, HostFsError>;
}

export class DiskRoom extends Context.Service<DiskRoom, Shape>()("alloco/storage/DiskRoom") {}

const SumRow = Schema.Struct({ bytes: Schema.Finite });

export interface Options {
  readonly volumesDir?: string;
}

const make = Effect.fn("DiskRoom.make")(function* (options: Options) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const volumesDir = options.volumesDir ?? DEFAULT_VOLUMES_DIR;
  const uploadsRoot = uploadsRootOf(volumesDir);
  const deciding = yield* Lease.mutex(LockOrder.Locks.diskRoom);
  const held = new Map<string, Map<symbol, number>>();
  const heldOn = (device: string) =>
    Arr.reduce([...(held.get(device)?.values() ?? [])], 0, (sum, bytes) => sum + bytes);

  /** Resolves the filesystem for `path` via its nearest existing ancestor. */
  const storageNear = (path: string): Effect.Effect<Storage, HostFsError> =>
    host.storageOf(path).pipe(
      Effect.catchTags({
        HostFsError: (error) => {
          const parent = path.slice(0, path.lastIndexOf("/"));
          return parent === "" || parent === path ? Effect.fail(error) : storageNear(parent);
        },
      }),
    );

  const uploadsOwed = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const [row] = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT coalesce(sum(total_bytes - offset_bytes), 0) AS bytes FROM upload
          WHERE completed_at IS NULL AND expires_at > ${now}
        `.pipe(Rows.all(SumRow)),
      ),
    );
    return row?.bytes ?? 0;
  }).pipe(Effect.orDie);

  const standingOn = (storage: Storage, uploads: Option.Option<Storage>, owed: number) => {
    const staged = Option.isSome(uploads) && uploads.value.device === storage.device ? owed : 0;
    const reserve = reserveOf(storage.totalBytes);
    const heldBytes = heldOn(storage.device) + staged;
    return { reserve, heldBytes, room: storage.availableBytes - reserve - heldBytes };
  };

  const decide = Effect.fn("DiskRoom.decide")(function* (
    what: string,
    claims: ReadonlyArray<Claim>,
  ) {
    const placed = yield* Effect.forEach(
      claims,
      (claim) => Effect.map(storageNear(claim.path), (storage) => ({ claim, storage })),
      { concurrency: 1 },
    );
    const uploads = yield* storageNear(uploadsRoot).pipe(Effect.option);
    const owed = yield* uploadsOwed;
    const needs = new Map<string, number>();
    for (const { claim, storage } of placed) {
      needs.set(storage.device, (needs.get(storage.device) ?? 0) + Math.max(0, claim.bytes));
    }
    const decided = new Set<string>();
    for (const { storage } of placed) {
      if (decided.has(storage.device)) continue;
      decided.add(storage.device);
      const { heldBytes, reserve, room } = standingOn(storage, uploads, owed);
      const needed = needs.get(storage.device) ?? 0;
      if (needed > room) {
        return yield* NoDiskRoom.make({
          what,
          neededBytes: needed,
          freeBytes: Math.max(0, room),
          availableBytes: storage.availableBytes,
          reserveBytes: reserve,
          heldBytes,
        });
      }
    }
    return needs;
  });

  const admit: Shape["admit"] = (what, claims) =>
    Effect.acquireRelease(
      deciding.use(
        Effect.map(decide(what, claims), (needs) => {
          const token = Symbol(what);
          for (const [device, bytes] of needs) {
            const claimed = held.get(device) ?? new Map<symbol, number>();
            claimed.set(token, bytes);
            held.set(device, claimed);
          }
          return { token, devices: [...needs.keys()] };
        }),
      ),
      ({ token, devices }) =>
        Effect.sync(() => {
          for (const device of devices) {
            const claimed = held.get(device);
            claimed?.delete(token);
            if (claimed?.size === 0) held.delete(device);
          }
        }),
    ).pipe(Effect.asVoid);

  const check: Shape["check"] = (what, claims) =>
    deciding.use(decide(what, claims).pipe(Effect.asVoid));

  const room: Shape["room"] = Effect.gen(function* () {
    const storage = yield* storageNear(volumesDir);
    const uploads = yield* storageNear(uploadsRoot).pipe(Effect.option);
    const owed = yield* uploadsOwed;
    return Math.max(0, standingOn(storage, uploads, owed).room);
  });

  return DiskRoom.of({ admit, check, room });
});

export const layer = (options: Options = {}) => Layer.effect(DiskRoom, make(options));
