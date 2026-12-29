/**
 * The disk space the node itself needs, outside the caps of volumes: archives, scratch and upload
 * parts. Work says what it needs before it starts, and is refused if that would leave the disk
 * less than its reserve, which keeps SQLite, logs and containers going.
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

import type { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { Conflict } from "#store/StoreErrors.ts";

import { DEFAULT_VOLUMES_DIR } from "./VolumeRows.ts";

/** 5% of a filesystem, at least 256 MiB and at most 8 GiB. */
export const reserveOf = (totalBytes: number) =>
  Math.min(8 * Bytes.GiB, Math.max(256 * Bytes.MiB, Math.ceil(totalBytes * 0.05)));

/** The one rule for a low disk, which Node Health shows too. */
export const belowReserve = (storage: Pick<Storage, "availableBytes" | "totalBytes">) =>
  storage.availableBytes < reserveOf(storage.totalBytes);

export const uploadsRootOf = (volumesDir: string) => `${volumesDir}/.uploads`;

export class NoDiskRoom extends Schema.TaggedError<NoDiskRoom>()("NoDiskRoom", {
  what: Schema.String,
  neededBytes: Schema.Finite,
  freeBytes: Schema.Finite,
  /** What running jobs and unfinished uploads have still to write. */
  heldBytes: Schema.Finite,
  reservedBytes: Schema.Finite,
}) {
  private say(why: string) {
    const needed = Bytes.format(this.neededBytes);
    return `Not enough disk space for ${this.what}: it needs ${needed}.${why} Free up space on the node and try again.`;
  }

  /** For anyone: what is free and held would tell them about the node and other organisations. */
  get general() {
    return this.say("");
  }

  override get message() {
    const [free, held, reserved] = [this.freeBytes, this.heldBytes, this.reservedBytes].map(
      (bytes) => Bytes.format(bytes),
    );
    return this.say(` ${free} is free: running jobs hold ${held}, and ${reserved} stays reserved.`);
  }
}

/** The refusal as `principal` may read it: in full only with the right to read Node Health. */
export const refusedFor =
  (authorizer: Authorizer["Service"], principal: Principal) => (refusal: NoDiskRoom) =>
    Effect.flatMap(
      authorizer.evaluate(principal, [{ action: "node.health.read", targets: {} }]),
      ({ decisions: [decision] }) => {
        const detail = decision?.status === "allow" ? refusal.message : refusal.general;
        return Conflict.make({ code: "node_disk_full", detail });
      },
    );

interface Claim {
  readonly path: string;
  readonly bytes: number;
  /** How many of them are on the disk by now, which its free space no longer has. */
  readonly written?: () => number;
}

interface Held extends Omit<Claim, "path"> {
  readonly device: string;
}

const sumOn = (device: string, held: Iterable<Held>) =>
  Arr.fromIterable(held).reduce(
    (sum, each) =>
      each.device === device ? sum + Math.max(0, each.bytes - (each.written?.() ?? 0)) : sum,
    0,
  );

const SumRow = Schema.Struct({ bytes: Schema.Finite });

export interface Options {
  readonly volumesDir?: string;
}

const make = Effect.fn("DiskRoom.make")(function* ({ volumesDir = DEFAULT_VOLUMES_DIR }: Options) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const deciding = yield* Lease.mutex(LockOrder.Locks.diskRoom);
  const held = new Set<Held>();

  /** The filesystem `path` will be on: that of the nearest folder there is. */
  const storageNear = (path: string): Effect.Effect<Storage, HostFsError> =>
    host.storageOf(path).pipe(
      Effect.catchTags({
        HostFsError: (error) => {
          const parent = path.slice(0, path.lastIndexOf("/"));
          return parent === "" ? Effect.fail(error) : storageNear(parent);
        },
      }),
    );

  /** What unfinished uploads have still to receive. */
  const owed = Effect.gen(function* () {
    const storage = yield* Effect.option(storageNear(uploadsRootOf(volumesDir)));
    const now = yield* Clock.currentTimeMillis;
    const { bytes } = yield* readDb.read(
      ReadSql.use((sql) =>
        sql`
          SELECT coalesce(sum(total_bytes - offset_bytes), 0) AS bytes FROM upload
          WHERE completed_at IS NULL AND expires_at > ${now}
        `.pipe(Rows.one(SumRow)),
      ),
    );
    return Option.toArray(Option.map(storage, ({ device }): Held => ({ device, bytes })));
  }).pipe(Effect.orDie);

  const standingOn = (storage: Storage) =>
    Effect.map(owed, (uploads) => {
      const freeBytes = storage.availableBytes;
      const heldBytes = sumOn(storage.device, [...held, ...uploads]);
      const reservedBytes = reserveOf(storage.totalBytes);
      return { freeBytes, heldBytes, reservedBytes, room: freeBytes - reservedBytes - heldBytes };
    });

  const decide = Effect.fn("DiskRoom.decide")(function* (
    what: string,
    claims: ReadonlyArray<Claim>,
  ) {
    const wanted: Array<Held> = [];
    for (const { bytes, path, ...claim } of claims) {
      const storage = yield* storageNear(path);
      wanted.push({ ...claim, device: storage.device, bytes: Math.max(0, bytes) });
      const needed = sumOn(storage.device, wanted);
      const { room, ...standing } = yield* standingOn(storage);
      if (needed > room) {
        return yield* NoDiskRoom.make({ what, neededBytes: needed, ...standing });
      }
    }
    return wanted;
  });

  /** Holds the room `claims` need until the scope closes. */
  const admit = (what: string, claims: ReadonlyArray<Claim>) =>
    Effect.acquireRelease(
      deciding.use(
        Effect.tap(decide(what, claims), (wanted) =>
          Effect.sync(() => wanted.forEach((each) => held.add(each))),
        ),
      ),
      (wanted) => Effect.sync(() => wanted.forEach((each) => held.delete(each))),
    ).pipe(Effect.asVoid);

  /** Refuses as `admit` does, and holds nothing. */
  const check = (what: string, claims: ReadonlyArray<Claim>) =>
    deciding.use(Effect.asVoid(decide(what, claims)));

  /** What more could be admitted now beside the volumes. */
  const room = storageNear(volumesDir).pipe(
    Effect.flatMap(standingOn),
    Effect.map(({ room: bytes }) => Math.max(0, bytes)),
  );

  return { admit, check, room };
});

export class DiskRoom extends Context.Service<DiskRoom>()("alloco/storage/DiskRoom", { make }) {}

export const layer = (options: Options = {}) => Layer.effect(DiskRoom, DiskRoom.make(options));
