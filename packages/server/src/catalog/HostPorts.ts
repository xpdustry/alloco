import type { Catalog } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Host TCP/UDP ports currently bound by any process on the node. */
export interface InUse {
  readonly tcp: ReadonlySet<number>;
  readonly udp: ReadonlySet<number>;
}

export const holds = (inUse: InUse, protocol: Catalog.Protocol, port: number) =>
  inUse[protocol].has(port);

interface Shape {
  /** Must be called outside any write transaction. */
  readonly inUse: Effect.Effect<InUse>;
}

export class HostPorts extends Context.Service<HostPorts, Shape>()("alloco/catalog/HostPorts") {}

const make = (read: Effect.Effect<InUse>) => Effect.succeed(HostPorts.of({ inUse: read }));

export const layer = (read: Effect.Effect<InUse>) => Layer.effect(HostPorts, make(read));
