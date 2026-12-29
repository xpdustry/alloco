import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Host } from "#host/Host.ts";
import { scene, write } from "#host/TestHost.ts";

import * as CgroupMetrics from "./CgroupMetrics.ts";

it.effect("counts traffic from the container's side, and none when a counter is missing", () =>
  Effect.gen(function* () {
    const { dir } = yield* scene();
    write(`${dir}/rx_bytes`, "100\n");
    write(`${dir}/tx_bytes`, "2000\n");
    write(`${dir}/rx_packets`, "1\n");
    assert.isNull(CgroupMetrics.trafficIn(dir));
    write(`${dir}/tx_packets`, "20\n");
    assert.deepStrictEqual(CgroupMetrics.trafficIn(dir), {
      rxBytes: 2000,
      txBytes: 100,
      rxPackets: 20,
      txPackets: 1,
    });
  }),
);

it.effect("leaves the page cache the kernel can drop out of the working set", () =>
  Effect.gen(function* () {
    const { host, dir } = yield* scene();
    const metrics = yield* Effect.provideService(CgroupMetrics.CgroupMetrics.make, Host, host);
    const workingSet = Effect.map(
      metrics.read({ cgroupPath: dir, veth: null }),
      ({ memory }) => memory.workingSet,
    );
    write(`${dir}/memory.current`, "10000\n");
    const unknown = yield* workingSet;
    write(`${dir}/memory.stat`, "anon 4096\nfile 8192\ninactive_file 6000\nactive_file 2192\n");
    const used = yield* workingSet;
    write(`${dir}/memory.current`, "5000\n");
    const allCache = yield* workingSet;
    assert.deepStrictEqual([unknown, used, allCache], [null, 4000, 0]);
  }),
);
