import { Settings } from "@alloco/runtime/engine/EngineSettings.ts";
import * as Live from "@alloco/runtime/engine/LiveEngine.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GatewayPorts from "#domains/GatewayPorts.ts";

import { NodeStopped } from "./NodeStopped.ts";

/** Files servers mount, rendered again at each start. */
export const managedDirOf = (stateDir: string) => `${stateDir}/managed`;
/** Short: a socket's path has at most 107 bytes. */
export const gatewaySocketDirOf = (stateDir: string) => `${stateDir}/gateway`;

const engine = (
  installation: string,
  gatewayPorts: GatewayPorts.GatewayPorts,
  overrides: { readonly socketPath?: string; readonly onlyRemoves?: boolean } = {},
) =>
  Layer.unwrap(
    Effect.map(Settings, (settings) =>
      Live.layer({
        installation,
        ...settings,
        ...overrides,
        hostPorts: GatewayPorts.listenersOf(gatewayPorts),
      }),
    ),
  ).pipe(Layer.orDie);

export const layer = (installation: string, gatewayPorts: GatewayPorts.GatewayPorts) =>
  engine(installation, gatewayPorts);

/** Starting an engine already removes interfaces it does not know, which a running node may use. */
export const removing = (installation: string, socketPath: string) =>
  Layer.unwrap(
    Effect.as(
      NodeStopped,
      engine(installation, GatewayPorts.DEFAULT, { socketPath, onlyRemoves: true }),
    ),
  );
