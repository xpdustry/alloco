import type { Catalog } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { InUse } from "./HostPorts.ts";

interface Shape {
  readonly hold: (protocol: Catalog.Protocol, port: number) => Effect.Effect<void>;
  readonly inUse: Effect.Effect<InUse>;
}

export class TestHostPorts extends Context.Service<TestHostPorts, Shape>()(
  "alloco/catalog/TestHostPorts",
) {}

const make = Effect.sync(() => {
  const held = { tcp: new Set<number>(), udp: new Set<number>() };
  return TestHostPorts.of({
    hold: (protocol, port) =>
      Effect.sync(() => {
        held[protocol].add(port);
      }),
    inUse: Effect.sync(() => ({ tcp: new Set(held.tcp), udp: new Set(held.udp) })),
  });
});

export const layer = Layer.effect(TestHostPorts, make);
