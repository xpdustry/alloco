import type { Catalog } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";

interface Shape {
  /** The node's public addresses, as configured: what provisioned DNS records point at. */
  readonly addresses: ReadonlyArray<string>;
  /** Readable by any authenticated session or token so callers can reach published ports. */
  readonly read: (principal: Principal) => Effect.Effect<Seen<Catalog.NodeIdentity>, ReadFailure>;
}

export class NodeIdentity extends Context.Service<NodeIdentity, Shape>()(
  "alloco/catalog/NodeIdentity",
) {}

const make = Effect.fn("NodeIdentity.make")(function* (identity: Catalog.NodeIdentity) {
  const authorizer = yield* Authorizer;
  return NodeIdentity.of({
    addresses: identity.addresses,
    read: (principal) => authorizer.read(principal, () => Effect.succeed(identity)),
  });
});

export const layer = (identity: Catalog.NodeIdentity) => Layer.effect(NodeIdentity, make(identity));
