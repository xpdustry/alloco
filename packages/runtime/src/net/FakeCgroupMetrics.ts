import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CgroupNotFound } from "#host/HostErrors.ts";

import { CgroupMetrics, type Usage } from "./CgroupMetrics.ts";

interface Shape {
  readonly set: (cgroupPath: string, usage: Usage | undefined) => Effect.Effect<void>;
}

export class FakeCgroupMetricsControl extends Context.Service<FakeCgroupMetricsControl, Shape>()(
  "alloco/net/FakeCgroupMetricsControl",
) {}

const make = Effect.sync(() => {
  const usages = new Map<string, Usage>();
  const metrics = CgroupMetrics.of({
    traffic: () => Effect.succeed(null),
    read: ({ cgroupPath, veth }) =>
      Effect.suspend(() => {
        const usage = usages.get(cgroupPath);
        if (usage === undefined) return CgroupNotFound.make({ path: cgroupPath });
        return Effect.succeed(veth === null ? { ...usage, traffic: null } : usage);
      }),
  });
  const control = FakeCgroupMetricsControl.of({
    set: (cgroupPath, usage) =>
      Effect.sync(() => {
        if (usage === undefined) usages.delete(cgroupPath);
        else usages.set(cgroupPath, usage);
      }),
  });
  return { metrics, control };
});

export const layer = Layer.effectContext(
  Effect.map(make, ({ metrics, control }) =>
    Context.make(CgroupMetrics, metrics).pipe(Context.add(FakeCgroupMetricsControl, control)),
  ),
);
