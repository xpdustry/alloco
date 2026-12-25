/**
 * A volume whose walk stopped at its bounds was not measured: what it counted by then says
 * nothing of what it holds. The one check the start gate and the metrics loop share reads it
 * as over its cap, however little it counted.
 */
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as TestStore from "#store/TestStore.ts";

import { onNode } from "./TestFiles.ts";
import { Volumes } from "./VolumeService.ts";

layer(TestStore.platform, { buildPerTest: true })("A volume its walk could not measure", (it) => {
  it.effect("counts as over its cap, for the start gate and the metrics alike", () =>
    onNode(
      ({ unit, volume, directory }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes;
          const host = yield* FakeHostControl;
          const live = yield* Host;
          const walked = Effect.fn("walked")(function* (unmeasured: boolean) {
            yield* host.setUsage(directory, {
              bytesUsed: 4096,
              inodesUsed: 2,
              ...(unmeasured ? { unmeasured: { reason: "depth", path: "d/d/d" } } : {}),
            });
            yield* live.invalidateDiskUsageCache(directory);
            const over = yield* volumes.isOverCap(volume.id);
            const listed = yield* volumes.overCapVolumes(unit);
            return {
              over,
              listed: listed.map((usage) => usage.unmeasured?.reason ?? "measured"),
            };
          });
          const measured = yield* walked(false);
          const stopped = yield* walked(true);
          assert.deepStrictEqual(measured, { over: false, listed: [] });
          assert.deepStrictEqual(stopped, { over: true, listed: ["depth"] });
        }),
      { softQuota: true },
    ),
  );
});
