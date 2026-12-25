import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { SharedClient } from "../api/sharedQueries.ts";
import { live, tracked } from "../api/tracked.ts";
import { diskOf } from "./metrics.ts";

const Disk = Schema.Struct({
  volumes: Schema.Finite,
  used: Schema.Finite,
  cap: Schema.Finite,
});

/** The disk a server's volumes use together, or null when one of them cannot be read. */
export class MeasureDisk extends Query.Service<MeasureDisk>()("panel/MeasureDisk", {
  args: { projectId: Ids.ProjectId, volumeIds: Schema.Array(Ids.VolumeId) },
  success: Schema.NullOr(Schema.Union([Disk, Schema.Literal("incomplete")])),
  error: Schema.Never,
  ...live,
  refetchInterval: "1 minute",
}) {
  static readonly layer = MeasureDisk.toLayer(
    Effect.map(
      SharedClient,
      ({ storage }) =>
        ({ volumeIds }) =>
          Effect.forEach(
            volumeIds,
            (volumeId) => Effect.option(storage.getVolumeUsage({ params: { volumeId } })),
            { concurrency: 4 },
          ).pipe(
            Effect.map((reads) =>
              diskOf(reads.map((read) => (read._tag === "None" ? undefined : read.value.usage))),
            ),
          ),
    ),
  );
  static readonly layerLive = tracked(MeasureDisk, {
    shape: "list",
    topics: ["volume"],
    ids: (_, { volumeIds }) => volumeIds,
    cursor: () => null,
  }).pipe(Layer.provide(MeasureDisk.layer), Layer.provide(SharedClient.layer));
}
