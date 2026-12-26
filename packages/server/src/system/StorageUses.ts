import { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ImageSummary } from "@alloco/runtime/engine/EngineTypes.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Num from "effect/Number";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";

import { BuildDisks } from "#builds/BuildDisks.ts";
import * as HealthVolumes from "#storage/HealthVolumes.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";

import type { StorageUses } from "./HostChecks.ts";
import { NodeSelf } from "./NodeContainer.ts";

const LARGEST = 3;

const VolumeRow = Schema.Struct({ id: Ids.VolumeId });
const SumRow = Schema.Struct({ bytes: Schema.Finite });

const preparedVolumes = ReadSql.use((sql) =>
  sql`
    SELECT v.id FROM volume v
    JOIN project j ON j.id = v.project_id AND j.deleted_at IS NULL
    JOIN volume_allocation a ON a.volume_id = v.id AND a.released_at IS NULL
    WHERE v.deleted_at IS NULL ORDER BY v.id
  `.pipe(Rows.all(VolumeRow)),
);

const localBackups = ReadSql.use((sql) =>
  sql`
    SELECT coalesce(sum(size_bytes), 0) AS bytes FROM backup
    WHERE state = 'done' AND destination_json ->> '$.kind' = 'local'
  `.pipe(Rows.one(SumRow)),
);

export const imageBytesOf = (images: ReadonlyArray<Pick<ImageSummary, "layers">>) =>
  Num.sumAll(new Map(Arr.flatMap(images, ({ layers }) => layers)).values());

export const make = Effect.fn("StorageUses.make")(function* (backupsDir: string | undefined) {
  const host = yield* Host;
  const readDb = yield* ReadDb;
  const volumes = yield* Volumes;
  const buildDisks = yield* BuildDisks;
  const engine = yield* Engine;

  return Effect.fn("StorageUses.on")(function* (device: string) {
    /** `bytes` if they are on this disk, 0 if they are on another, `null` where nothing says. */
    const on = (dir: string, bytes: number) =>
      host.storageOf(dir).pipe(
        Effect.map((storage): number | null => (storage.device === device ? bytes : 0)),
        Effect.orElseSucceed(() => null),
      );
    const sizes = yield* volumes.lastSizes;
    const prepared = yield* readDb.read(preparedVolumes);
    const measured = Arr.flatMap(prepared, ({ id }) => {
      const bytes = sizes.get(id);
      return bytes === undefined ? [] : [{ id, bytes }];
    });
    const largest = Arr.take(
      Arr.sort(
        measured,
        Order.mapInput(Order.flip(Order.Number), ({ bytes }: { readonly bytes: number }) => bytes),
      ),
      LARGEST,
    );
    const named = yield* readDb.read(HealthVolumes.describe(largest));
    const storageDir = yield* (yield* NodeSelf).storageDir;
    const images = yield* Effect.option(engine.listImages);
    const cache = yield* buildDisks.cacheBytes;
    const backups = yield* readDb.read(localBackups);
    const uses: StorageUses = {
      volumeBytes:
        measured.length === prepared.length
          ? Num.sumAll(Arr.map(measured, ({ bytes }) => bytes))
          : null,
      largestVolumes: Arr.map(named, ({ bytes, ...volume }) => ({ volume, bytes })),
      buildCacheBytes: Option.getOrNull(cache),
      imageBytes:
        Option.isNone(storageDir) || Option.isNone(images)
          ? null
          : yield* on(storageDir.value, imageBytesOf(images.value)),
      backupBytes: backupsDir === undefined ? null : yield* on(backupsDir, backups.bytes),
    };
    return uses;
  });
});
