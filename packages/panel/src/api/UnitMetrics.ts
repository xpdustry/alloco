import { Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Query } from "effect/ui";

import { Problem, problemOf } from "../ui/problem.ts";
import { LiveEvents, type Reading } from "./LiveEvents.ts";
import { ServerClient } from "./ServerApi.ts";

type Metrics = Runtime.UnitMetrics;

/** An hour of samples, one every 2 seconds. */
const KEPT = 1800;
/** The event stream only adds samples, so the rollups are read again. */
const REFRESH = Duration.minutes(5);
const PACE = Duration.millis(250);

const timeOf = (sample: Runtime.MetricSample) => DateTime.toEpochMillis(sample.sampledAt);

const later = (
  samples: ReadonlyArray<Runtime.MetricSample>,
  added: ReadonlyArray<Runtime.MetricSample>,
) => {
  const last = samples.at(-1);
  const since = last === undefined ? Number.NEGATIVE_INFINITY : timeOf(last);
  const fresh = added.filter((sample) => timeOf(sample) > since);
  return fresh.length === 0 ? samples : Arr.takeRight([...samples, ...fresh], KEPT);
};

type Step =
  | { readonly _tag: "Read"; readonly metrics: Metrics }
  | { readonly _tag: "Heard"; readonly samples: ReadonlyArray<Reading> };

interface State {
  readonly metrics: Metrics | null;
  /** Samples that arrive before the first read answers. */
  readonly early: ReadonlyArray<Runtime.MetricSample>;
}

const next = ({ metrics, early }: State, step: Step): State => {
  if (step._tag === "Read") {
    const samples = later(step.metrics.samples, metrics?.samples ?? early);
    return { metrics: { ...step.metrics, samples }, early: [] };
  }
  return metrics === null
    ? { metrics, early: [...early, ...step.samples] }
    : { metrics: { ...metrics, samples: later(metrics.samples, step.samples) }, early };
};

export class UnitMetrics extends Query.StreamService<UnitMetrics>()("panel/UnitMetrics", {
  args: { unitId: Ids.UnitId },
  success: Schema.toType(Runtime.UnitMetrics),
  error: Problem,
  idleTimeToLive: "30 seconds",
}) {
  static readonly layer = UnitMetrics.toLayer(
    Effect.gen(function* () {
      const { readings } = yield* LiveEvents;
      const { runtime } = yield* ServerClient;
      return ({ unitId }) => {
        const read = runtime.getUnitMetrics({ params: { unitId }, query: {} }).pipe(
          Effect.mapBoth({
            onSuccess: ({ metrics }): Step => ({ _tag: "Read", metrics }),
            onFailure: problemOf,
          }),
        );
        const heard = readings.pipe(
          Stream.filter((reading) => reading.unitId === unitId),
          Stream.groupedWithin(64, PACE),
          Stream.map((samples): Step => ({ _tag: "Heard", samples })),
        );
        return Stream.merge(
          heard,
          Stream.concat(
            Stream.fromEffect(read),
            Stream.fromSchedule(Schedule.spaced(REFRESH)).pipe(
              Stream.mapEffect(() => Effect.option(read)),
              Stream.map(Option.toArray),
              Stream.flattenIterable,
            ),
          ),
        ).pipe(
          Stream.scan<State, Step>(() => ({ metrics: null, early: [] }), next),
          Stream.map(({ metrics }) => (metrics === null ? [] : [metrics])),
          Stream.flattenIterable,
          Stream.changes,
        );
      };
    }),
  ).pipe(Layer.provide(ServerClient.layer));
}
