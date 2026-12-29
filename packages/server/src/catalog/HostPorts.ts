import type { Catalog } from "@alloco/contract";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** The host ports any process on the node listens on. */
export type InUse = Readonly<Record<Catalog.Protocol, ReadonlySet<number>>>;

export const holds = (inUse: InUse, protocol: Catalog.Protocol, port: number) =>
  inUse[protocol].has(port);

export class HostPorts extends Context.Service<
  HostPorts,
  { readonly inUse: Effect.Effect<InUse> }
>()("alloco/catalog/HostPorts") {}

export const layer = (inUse: Effect.Effect<InUse>) =>
  Layer.succeed(HostPorts, HostPorts.of({ inUse }));
