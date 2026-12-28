import { type Catalog, VERSION } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";

interface Shape {
  /** The node's public addresses, as configured: what provisioned DNS records point at. */
  readonly addresses: ReadonlyArray<string>;
  /** Readable by any authenticated session or token so callers can reach published ports. */
  readonly read: (
    principal: Principal,
    offer: Effect.Effect<string | null>,
  ) => Effect.Effect<Seen<Catalog.NodeIdentity>, ReadFailure>;
}

export class NodeIdentity extends Context.Service<NodeIdentity, Shape>()(
  "alloco/domains/NodeIdentity",
) {}

export interface Options {
  /** The node's name, read at each call: it changes in the node settings while the node runs. */
  readonly name: string | Effect.Effect<string>;
  readonly addresses: ReadonlyArray<string>;
}

const make = Effect.fn("NodeIdentity.make")(function* (options: Options) {
  const authorizer = yield* Authorizer;
  const name = typeof options.name === "string" ? Effect.succeed(options.name) : options.name;
  return NodeIdentity.of({
    addresses: options.addresses,
    read: (principal, offer) =>
      authorizer.read(principal, (viewer) =>
        Effect.gen(function* () {
          const version = yield* offer;
          const availableVersion =
            version !== null &&
            (yield* viewer.decide({ action: "system.update", targets: {} })).status === "allow"
              ? version
              : null;
          return {
            name: yield* name,
            addresses: options.addresses,
            version: VERSION,
            availableVersion,
          };
        }),
      ),
  });
});

export const layer = (options: Options) => Layer.effect(NodeIdentity, make(options));
