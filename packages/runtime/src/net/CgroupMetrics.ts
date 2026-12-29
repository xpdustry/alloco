import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Host } from "#host/Host.ts";
import type { CgroupMetrics as HostCgroup } from "#host/HostResults.ts";
import { counterIn, fieldIn } from "#host/NodeInspection.ts";

import type { VethName } from "./NetworkInterfaceNames.ts";

export interface Traffic {
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly rxPackets: number;
  readonly txPackets: number;
}

/** What could not be read is `null`, never 0: a 0 would look like a counter that started over. */
export interface Usage extends HostCgroup {
  /** `workingSet` leaves out the page cache the kernel can drop. */
  readonly memory: HostCgroup["memory"] & { readonly workingSet: number | null };
  readonly traffic: Traffic | null;
}

/** What a container received and sent. The host's end of a veth pair counts the other way round. */
export const trafficIn = (statistics: string): Traffic | null => {
  const rxBytes = counterIn(`${statistics}/tx_bytes`);
  const txBytes = counterIn(`${statistics}/rx_bytes`);
  const rxPackets = counterIn(`${statistics}/tx_packets`);
  const txPackets = counterIn(`${statistics}/rx_packets`);
  return rxBytes === null || txBytes === null || rxPackets === null || txPackets === null
    ? null
    : { rxBytes, txBytes, rxPackets, txPackets };
};

const make = Effect.gen(function* () {
  const host = yield* Host;
  const traffic = (veth: VethName) =>
    Effect.sync(() => trafficIn(`/sys/class/net/${veth}/statistics`));

  return {
    traffic,
    /** `veth` is `null` for a container without a network. */
    read: Effect.fn("CgroupMetrics.read")(function* (target: {
      readonly cgroupPath: string;
      readonly veth: VethName | null;
    }) {
      const { cgroupPath, veth } = target;
      const cgroup = yield* host.readCgroupMetrics(cgroupPath);
      const { current } = cgroup.memory;
      const inactive = fieldIn(`${cgroupPath}/memory.stat`, "inactive_file");
      const workingSet =
        current === null || inactive === null ? null : Math.max(0, current - inactive);
      const usage: Usage = {
        ...cgroup,
        memory: { ...cgroup.memory, workingSet },
        traffic: veth === null ? null : yield* traffic(veth),
      };
      return usage;
    }),
  };
});

export class CgroupMetrics extends Context.Service<CgroupMetrics>()("alloco/net/CgroupMetrics", {
  make,
}) {}

export const layer = Layer.effect(CgroupMetrics, make);
