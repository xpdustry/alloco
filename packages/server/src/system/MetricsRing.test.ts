import { Ids } from "@alloco/contract";
import { assert, describe, it } from "@effect/vitest";

import { type Sample, SampleRing } from "./MetricsRing.ts";

const RUN = Ids.RunId.make(`run_0${"1".repeat(25)}`);
const NEXT = Ids.RunId.make(`run_0${"2".repeat(25)}`);

const sample = (sampledAt: number, rx: number, runId = RUN): Sample => ({
  runId,
  sampledAt,
  intervalMs: 2000,
  cpuCores: 0.5,
  memoryBytes: sampledAt,
  rxBytesTotal: rx,
  txBytesTotal: 0,
  readBytesTotal: 0,
  writtenBytesTotal: 0,
});

const filled = (capacity: number, samples: ReadonlyArray<Sample>) => {
  const ring = new SampleRing(capacity);
  for (const each of samples) ring.push(each);
  return ring;
};

describe("SampleRing", () => {
  it("keeps samples in order past its first capacity, and expires the oldest first", () => {
    const ring = filled(
      2,
      [1, 2, 3, 4, 5].map((at) => sample(at * 1000, at)),
    );
    ring.expireThrough(2000);
    ring.push(sample(6000, 6));
    assert.deepStrictEqual(
      ring.samples(0).map((each) => each.sampledAt),
      [3000, 4000, 5000, 6000],
    );
    assert.strictEqual(ring.size, 4);
    assert.deepStrictEqual(ring.samples(4500), [sample(5000, 5), sample(6000, 6)]);
  });

  it("wraps around without growing while expiry keeps pace", () => {
    const ring = new SampleRing(3);
    for (let at = 1; at <= 10; at++) {
      ring.expireThrough((at - 3) * 1000);
      ring.push(sample(at * 1000, at));
    }
    assert.deepStrictEqual(
      ring.samples(0).map((each) => each.rxBytesTotal),
      [8, 9, 10],
    );
  });

  it("rolls up each finished minute between the bounds, growing counters within a run", () => {
    const ring = filled(4, [
      sample(0, 0),
      sample(30_000, 100),
      sample(60_000, 150),
      // A new run counts in full; so does a counter that went backwards.
      sample(70_000, 40, NEXT),
      sample(80_000, 10, NEXT),
      sample(120_000, 20, NEXT),
    ]);
    const rollups = ring.rollups(Number.NEGATIVE_INFINITY, 120_000);
    assert.deepStrictEqual(
      rollups.map((each) => [each.bucket, each.rxBytes, each.memoryBytesMax, each.cpuNanos]),
      [
        [0, 100, 30_000, 2_000_000_000],
        [60_000, 50 + 40 + 10, 80_000, 3_000_000_000],
      ],
    );
    assert.deepStrictEqual(
      ring.rollups(0, 180_000).map((each) => [each.bucket, each.rxBytes]),
      [
        [60_000, 100],
        [120_000, 10],
      ],
    );
  });

  it("grows the oldest kept sample from the last expired one of the same run", () => {
    const ring = filled(2, [sample(0, 100), sample(60_000, 130), sample(61_000, 135)]);
    ring.expireThrough(0);
    assert.deepStrictEqual(
      ring.rollups(0, 120_000).map((each) => each.rxBytes),
      [35],
    );
  });
});
