import { Events, Ids } from "@alloco/contract";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MutableRef from "effect/MutableRef";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { Query } from "effect/ui";

import { LiveEvents, type Reading } from "./LiveEvents.ts";

const Rate = Schema.Struct({ rxBytesPerSec: Schema.Finite, txBytesPerSec: Schema.Finite });
export type Rate = typeof Rate.Type;

const Sample = Schema.Struct({
  ...Struct.pick(Events.UnitMetricsEvent.fields.data.fields, [
    "runId",
    "cpuCores",
    "memoryBytes",
    "rxBytesTotal",
    "txBytesTotal",
  ]),
  sampledAt: Schema.DateTimeUtc,
  /** Null until a second sample of the same run. */
  rate: Schema.NullOr(Rate),
});
export type Sample = typeof Sample.Type;

export type Readings = ReadonlyMap<Ids.UnitId, Sample>;

/** The node samples each server every 2 seconds. */
const PACE = Duration.millis(500);

const rateSince = (previous: Sample | undefined, next: Reading): Rate | null => {
  if (previous === undefined || previous.runId !== next.runId) return null;
  const rx = next.rxBytesTotal - previous.rxBytesTotal;
  const tx = next.txBytesTotal - previous.txBytesTotal;
  if (rx < 0 || tx < 0) return null;
  const elapsed = Duration.toMillis(DateTime.distance(previous.sampledAt, next.sampledAt));
  const seconds = (elapsed > 0 ? elapsed : next.intervalMs) / 1000;
  return seconds > 0 ? { rxBytesPerSec: rx / seconds, txBytesPerSec: tx / seconds } : null;
};

const fold = (samples: Readings, batch: ReadonlyArray<Reading>): Readings => {
  const next = new Map(samples);
  for (const reading of batch) {
    const { unitId, runId, cpuCores, memoryBytes, rxBytesTotal, txBytesTotal, sampledAt } = reading;
    next.set(unitId, {
      runId,
      cpuCores,
      memoryBytes,
      rxBytesTotal,
      txBytesTotal,
      sampledAt,
      rate: rateSince(next.get(unitId), reading),
    });
  }
  return next;
};

/** The same readings, for a command that needs them once. */
export class LatestReadings extends Context.Service<
  LatestReadings,
  MutableRef.MutableRef<Readings>
>()("panel/LatestReadings") {
  static readonly layer = Layer.sync(LatestReadings, () => MutableRef.make<Readings>(new Map()));
}

export class LiveReadings extends Query.StreamService<LiveReadings>()("panel/LiveReadings", {
  args: {},
  success: Schema.ReadonlyMap(Ids.UnitId, Sample),
}) {
  static readonly layer = LiveReadings.toLayer(
    Effect.gen(function* () {
      const { readings } = yield* LiveEvents;
      const latest = yield* LatestReadings;
      return () =>
        readings.pipe(
          Stream.groupedWithin(256, PACE),
          Stream.scan<Readings, ReadonlyArray<Reading>>(() => MutableRef.get(latest), fold),
          Stream.tap((samples) => Effect.sync(() => MutableRef.set(latest, samples))),
        );
    }),
  );
}
