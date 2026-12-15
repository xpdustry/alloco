import * as Layer from "effect/Layer";

import * as EngineWatcher from "./EngineWatcher.ts";
import * as ImageCollector from "./ImageCollector.ts";
import * as MetricsLoop from "./MetricsLoop.ts";
import * as NodeProbe from "./NodeProbe.ts";
import * as UnitReconciler from "./UnitReconciler.ts";

export interface Options extends NodeProbe.Options, UnitReconciler.Options {
  readonly metrics?: Omit<MetricsLoop.Options, "cgroupRoot">;
  readonly engineWatcher?: EngineWatcher.Options;
}

/** Operation steps need the reconciler before the operation runner can be built. */
export const core = (options: Options = {}) =>
  UnitReconciler.layer(options).pipe(
    Layer.provideMerge(NodeProbe.layer(options)),
    Layer.provideMerge(ImageCollector.layer({ workerImage: options.workerImage })),
  );

/** Metrics loop and engine watcher (sits above `OperationRunner`). */
export const top = (options: Options = {}) =>
  Layer.mergeAll(
    MetricsLoop.layer({
      ...options.metrics,
      ...(options.cgroupRoot === undefined ? {} : { cgroupRoot: options.cgroupRoot }),
    }),
    EngineWatcher.layer(options.engineWatcher),
  );

export const layer = (options: Options = {}) =>
  top(options).pipe(Layer.provideMerge(core(options)));
