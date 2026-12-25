import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as CgroupMetrics from "./CgroupMetrics.ts";
import * as FakeCgroupMetrics from "./FakeCgroupMetrics.ts";
import * as Names from "./NetworkInterfaceNames.ts";

it("reads the host's end of the veth pair from the container's side", () => {
  assert.deepStrictEqual(
    CgroupMetrics.trafficOf({
      rx_bytes: "100\n",
      tx_bytes: "2000\n",
      rx_packets: "1\n",
      tx_packets: "20\n",
    }),
    { rxBytes: 2000, txBytes: 100, rxPackets: 20, txPackets: 1 },
  );
});

it("reports traffic it cannot read as missing, not as 0", () => {
  const counters = { rx_bytes: "100", tx_bytes: "", rx_packets: "1", tx_packets: "20" };
  assert.isNull(CgroupMetrics.trafficOf(counters));
});

it("leaves page cache the kernel can drop out of the working set", () => {
  const stat = "anon 4096\nfile 8192\ninactive_file 6000\nactive_file 2192\n";
  assert.strictEqual(CgroupMetrics.workingSet(10_000, stat), 4000);
  assert.strictEqual(CgroupMetrics.workingSet(5000, stat), 0);
  assert.isNull(CgroupMetrics.workingSet(null, stat));
  assert.isNull(CgroupMetrics.workingSet(10_000, undefined));
});

it.effect("the fake answers as the kernel does for a container without a network, or gone", () =>
  Effect.gen(function* () {
    const metrics = yield* CgroupMetrics.CgroupMetrics;
    const control = yield* FakeCgroupMetrics.FakeCgroupMetricsControl;
    const cgroupPath = "/sys/fs/cgroup/a1";
    const veth = Names.vethOf("test", "a1");
    const traffic = { rxBytes: 1, txBytes: 2, rxPackets: 3, txPackets: 4 };
    yield* control.set(cgroupPath, {
      cpu: null,
      memory: { current: 10, max: "max", swapMax: null, events: null, workingSet: 5 },
      io: null,
      pids: { current: 1, max: "max" },
      traffic,
    });
    const online = yield* metrics.read({ cgroupPath, veth });
    assert.deepStrictEqual(online.traffic, traffic);
    const offline = yield* metrics.read({ cgroupPath, veth: null });
    assert.isNull(offline.traffic);
    yield* control.set(cgroupPath, undefined);
    const gone = yield* Effect.flip(metrics.read({ cgroupPath, veth }));
    assert.strictEqual(gone._tag, "CgroupNotFound");
  }).pipe(Effect.provide(FakeCgroupMetrics.layer)),
);
