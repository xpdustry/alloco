/**
 * A volume whose walk stopped at its bounds was not measured: what it counted by then says
 * nothing of what it holds. The one check the start gate and the metrics loop share reads it
 * as over its cap, however little it counted.
 */
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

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

  it.effect("is never stopped by alloco on a walk while the kernel's verdict is pending", () =>
    Effect.gen(function* () {
      const verdict = yield* Ref.make(Option.some(true));
      const answersOnRead = yield* Ref.make(false);
      const read = Effect.tap(Ref.get(verdict), () =>
        Effect.flatMap(Ref.get(answersOnRead), (answers) =>
          answers ? Ref.set(verdict, Option.some(true)) : Effect.void,
        ),
      );
      const guard = Layer.succeed(
        QuotaGuard,
        QuotaGuard.of({
          hardQuotasAllowed: Effect.map(
            read,
            Option.getOrElse(() => false),
          ),
          verdict: read,
          firstVerdict: Ref.get(verdict),
          settle: (allowed) => Ref.set(verdict, Option.some(allowed)),
          probeWith: () => Effect.void,
        }),
      );
      yield* onNode(
        ({ unit, volume, directory }) =>
          Effect.gen(function* () {
            const volumes = yield* Volumes;
            assert.strictEqual(volume.allocation?.preparation.quota, "hard");
            yield* (yield* FakeHostControl).setUsage(directory, {
              bytesUsed: 2 * volume.capBytes,
              inodesUsed: 2,
            });
            yield* (yield* Host).invalidateDiskUsageCache(directory);
            const listedAs = Effect.map(volumes.overCapVolumes(unit), (over) =>
              over.map((usage) => usage.source),
            );
            const kernel = yield* listedAs;
            assert.deepStrictEqual(kernel, [], "allowed: the kernel holds the cap");
            yield* Ref.set(verdict, Option.none());
            const pending = yield* listedAs;
            assert.deepStrictEqual(pending, [], "pending: the kernel may hold the cap");
            yield* Ref.set(verdict, Option.some(false));
            const denied = yield* listedAs;
            assert.deepStrictEqual(denied, ["walk"], "denied: alloco holds the cap");
            yield* Ref.set(verdict, Option.none());
            yield* Ref.set(answersOnRead, true);
            const answeredMeanwhile = yield* listedAs;
            assert.deepStrictEqual(answeredMeanwhile, [], "the walk began while it was pending");
            yield* Ref.set(answersOnRead, false);
            yield* (yield* FakeHostControl).setQuotaUnavailable("no project quotas here");
            const unavailable = yield* listedAs;
            assert.deepStrictEqual(unavailable, ["walk"], "allowed, but the kernel cannot cap it");
          }),
        { quotaGuard: guard },
      );
    }),
  );
});
