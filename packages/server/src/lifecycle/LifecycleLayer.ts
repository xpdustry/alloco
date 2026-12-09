import * as Layer from "effect/Layer";

import * as EngineWatcher from "./EngineWatcher.ts";
import * as ImageCollector from "./ImageCollector.ts";
import * as MetricsLoop from "./MetricsLoop.ts";
import * as NodeProbe from "./NodeProbe.ts";
import type * as Supervision from "./reconciler/Supervision.ts";
import type * as UnitProbes from "./UnitProbes.ts";
import * as UnitReconciler from "./UnitReconciler.ts";

export interface Options {
  readonly volumesDir?: string;
  readonly cgroupRoot?: string;
  readonly usernsRemapOffset?: number;
  /** Pinned worker image used by `NodeProbe`'s live seccomp guard probe. */
  readonly workerImage?: string | undefined;
  readonly policy?: Partial<Supervision.Policy>;
  /** How `tcp` and `http` readiness checks ask a unit; a fake node has no bridge to ask over. */
  readonly probe?: UnitProbes.Probe | undefined;
  readonly metrics?: Omit<MetricsLoop.Options, "cgroupRoot">;
  readonly engineWatcher?: EngineWatcher.Options;
}

const cgroupRootOf = (options: Options) =>
  options.cgroupRoot === undefined ? {} : { cgroupRoot: options.cgroupRoot };

/** Reconciler and dependencies needed by operation step handlers (sits below `OperationRunner`). */
export const core = (options: Options = {}) => {
  const remap =
    options.usernsRemapOffset === undefined ? {} : { usernsRemapOffset: options.usernsRemapOffset };
  const base = NodeProbe.layer({
    ...(options.volumesDir === undefined ? {} : { volumesDir: options.volumesDir }),
    ...(options.workerImage === undefined ? {} : { workerImage: options.workerImage }),
    ...remap,
  }).pipe(Layer.provideMerge(ImageCollector.layer({ workerImage: options.workerImage })));
  return UnitReconciler.layer({
    ...cgroupRootOf(options),
    ...remap,
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    probe: options.probe,
  }).pipe(Layer.provideMerge(base));
};

/** Metrics loop and engine watcher (sits above `OperationRunner`). */
export const top = (options: Options = {}) =>
  Layer.mergeAll(
    MetricsLoop.layer({ ...options.metrics, ...cgroupRootOf(options) }),
    EngineWatcher.layer(options.engineWatcher),
  );

export const layer = (options: Options = {}) =>
  top(options).pipe(Layer.provideMerge(core(options)));
