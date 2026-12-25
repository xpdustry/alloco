import { Settings } from "@alloco/runtime/engine/EngineSettings.ts";
import * as Live from "@alloco/runtime/engine/LiveEngine.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GatewayPorts from "#domains/GatewayPorts.ts";

/** Files servers mount, rendered again at each start. */
export const managedDirOf = (stateDir: string) => `${stateDir}/managed`;
/** Short: a socket's path has at most 107 bytes. */
export const gatewaySocketDirOf = (stateDir: string) => `${stateDir}/gateway`;

interface Overrides {
  readonly socketPath?: string;
  readonly onlyRemoves?: boolean;
  readonly gatewayPorts?: GatewayPorts.GatewayPorts;
}

export const layer = (
  installation: string,
  { socketPath, onlyRemoves = false, gatewayPorts = GatewayPorts.DEFAULT }: Overrides = {},
) =>
  Layer.unwrap(
    Effect.map(Settings, (settings) =>
      Live.layer({
        installation,
        ...settings,
        onlyRemoves,
        ...(socketPath === undefined ? {} : { socketPath }),
        hostPorts: GatewayPorts.listenersOf(gatewayPorts),
      }),
    ),
  ).pipe(Layer.orDie);
