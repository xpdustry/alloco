import { Host } from "@alloco/runtime/host/Host.ts";
import { hasPublicIpv6 } from "@alloco/runtime/host/HostResults.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

interface Shape {
  readonly ipv6: Effect.Effect<boolean>;
  readonly missingControllers: Effect.Effect<ReadonlyArray<string>>;
  readonly nodeContainerId: Effect.Effect<string | undefined>;
}

export class NodeCapabilities extends Context.Service<NodeCapabilities, Shape>()(
  "alloco/system/NodeCapabilities",
) {}

export interface Detected {
  readonly missingControllers: ReadonlyArray<string>;
  readonly ipv6: boolean | undefined;
  readonly nodeContainerId: string | undefined;
}

const make = Effect.fn("NodeCapabilities.make")(function* (current: Effect.Effect<Detected>) {
  const host = yield* Host;
  return NodeCapabilities.of({
    missingControllers: Effect.map(current, (found) => found.missingControllers),
    nodeContainerId: Effect.map(current, (found) => found.nodeContainerId),
    ipv6: Effect.flatMap(current, ({ ipv6 }) =>
      ipv6 === undefined ? Effect.map(host.probeIpv6, hasPublicIpv6) : Effect.succeed(ipv6),
    ),
  });
});

export const layer = (current: Effect.Effect<Detected>) =>
  Layer.effect(NodeCapabilities, make(current));
