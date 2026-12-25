import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CgroupParse from "#host/CgroupParse.ts";
import { Host } from "#host/Host.ts";
import type { CgroupNotFound } from "#host/HostErrors.ts";
import type { CgroupMetrics as HostCgroup } from "#host/HostResults.ts";

import type { VethName } from "./NetworkInterfaceNames.ts";

export interface Traffic {
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly rxPackets: number;
  readonly txPackets: number;
}

/** A source that could not be read is `null`, never 0: a 0 would look like a counter reset. */
export interface Usage extends HostCgroup {
  readonly memory: HostCgroup["memory"] & {
    readonly workingSet: number | null;
  };
  readonly traffic: Traffic | null;
}

interface Target {
  readonly cgroupPath: string;
  /** The host's end of the container's veth pair, or `null` for a container without a network. */
  readonly veth: VethName | null;
}

interface Shape {
  readonly read: (target: Target) => Effect.Effect<Usage, CgroupNotFound>;
  readonly traffic: (veth: VethName) => Effect.Effect<Traffic | null>;
}

export class CgroupMetrics extends Context.Service<CgroupMetrics, Shape>()(
  "alloco/net/CgroupMetrics",
) {}

export const workingSet = (current: number | null, stat: string | undefined): number | null => {
  const inactive = stat === undefined ? null : CgroupParse.inactiveFile(stat);
  return current === null || inactive === null ? null : Math.max(0, current - inactive);
};

export interface HostCounters {
  readonly rx_bytes: string;
  readonly tx_bytes: string;
  readonly rx_packets: string;
  readonly tx_packets: string;
}

/** The two ends of a veth pair mirror each other: what the host's end receives, the container sent. */
export const trafficOf = (host: HostCounters): Traffic | null => {
  const rxBytes = CgroupParse.counter(host.tx_bytes);
  const txBytes = CgroupParse.counter(host.rx_bytes);
  const rxPackets = CgroupParse.counter(host.tx_packets);
  const txPackets = CgroupParse.counter(host.rx_packets);
  return rxBytes === null || txBytes === null || rxPackets === null || txPackets === null
    ? null
    : { rxBytes, txBytes, rxPackets, txPackets };
};

const make = Effect.gen(function* () {
  const host = yield* Host;
  const fs = yield* FileSystem.FileSystem;

  const readTraffic = (veth: VethName) => {
    const counter = (name: keyof HostCounters) =>
      fs.readFileString(`/sys/class/net/${veth}/statistics/${name}`);
    return Effect.all(
      {
        rx_bytes: counter("rx_bytes"),
        tx_bytes: counter("tx_bytes"),
        rx_packets: counter("rx_packets"),
        tx_packets: counter("tx_packets"),
      },
      { concurrency: 1 },
    ).pipe(
      Effect.map(trafficOf),
      Effect.orElseSucceed(() => null),
    );
  };

  return CgroupMetrics.of({
    traffic: readTraffic,
    read: Effect.fn("CgroupMetrics.read")(function* ({ cgroupPath, veth }) {
      const cgroup = yield* host.readCgroupMetrics(cgroupPath);
      const stat = yield* Effect.option(fs.readFileString(`${cgroupPath}/memory.stat`));
      return {
        ...cgroup,
        memory: {
          ...cgroup.memory,
          workingSet: workingSet(cgroup.memory.current, Option.getOrUndefined(stat)),
        },
        traffic: veth === null ? null : yield* readTraffic(veth),
      };
    }),
  });
});

export const layer = Layer.effect(CgroupMetrics, make);
