import * as Layer from "effect/Layer";

import * as MetricsLoop from "#system/MetricsLoop.ts";
import * as NodeHealth from "#system/NodeHealth.ts";
import * as NodeProbe from "#system/NodeProbe.ts";

import * as EnginePhase from "./EnginePhase.ts";
import * as EngineWatcher from "./EngineWatcher.ts";
import * as ImageCollector from "./ImageCollector.ts";
import * as UnitContainers from "./UnitContainers.ts";
import * as UnitReconciler from "./UnitReconciler.ts";

export interface Options extends NodeProbe.Options, UnitReconciler.Options {
  readonly metrics?: MetricsLoop.Options;
}

/** Operation steps need the reconciler before the operation runner can be built. */
export const core = (options: Options = {}) =>
  UnitContainers.layer.pipe(
    Layer.provideMerge(UnitReconciler.layer(options)),
    Layer.provideMerge(NodeProbe.layer(options)),
    Layer.provideMerge(NodeHealth.layer),
    Layer.provideMerge(ImageCollector.layer({ workerImage: options.workerImage })),
    Layer.provideMerge(EnginePhase.layer),
  );

/** Metrics loop and engine watcher (sits above `OperationRunner`). */
export const top = (options: Options = {}) =>
  Layer.mergeAll(MetricsLoop.layer(options.metrics), EngineWatcher.layer);

export const layer = (options: Options = {}) =>
  top(options).pipe(Layer.provideMerge(core(options)));
