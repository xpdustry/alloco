import * as Client from "@alloco/core/http/HttpClientConfig.ts";
import * as BunCrypto from "@effect/platform-bun/BunCrypto";
import * as BunServices from "@effect/platform-bun/BunServices";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as Host from "../host/Host.ts";
import * as CgroupMetrics from "../net/CgroupMetrics.ts";
import * as DnsRegistry from "../net/DnsRegistry.ts";
import * as DnsServer from "../net/DnsServer.ts";
import type * as Firewall from "../net/Firewall.ts";
import * as Kernel from "../net/Kernel.ts";
import * as NetworkRuntime from "../net/NetworkRuntime.ts";
import * as PortRelay from "../net/PortRelay.ts";
import * as ContainerdEngine from "./containerd/ContainerdEngine.ts";
import * as Grpc from "./containerd/Grpc.ts";
import * as Engine from "./Engine.ts";

export { DEFAULT_SOCKET } from "./containerd/Grpc.ts";

export interface Options extends ContainerdEngine.Options {
  /** Ports of the host that containers with internet access may use. */
  readonly hostPorts: ReadonlyArray<Firewall.HostPort>;
}

const networks = ({ installation, stateDir, hostPorts }: Options) =>
  Layer.unwrap(
    Path.Path.useSync((path) =>
      NetworkRuntime.layer({ installation }).pipe(
        Layer.provide(
          Kernel.layer({ installation, stateDir: path.join(stateDir, "net"), hostPorts }),
        ),
        Layer.provide([DnsServer.layer(), PortRelay.layer]),
        Layer.provide(Layer.fresh(DnsRegistry.layer)),
      ),
    ),
  );

const platform = Layer.mergeAll(
  BunServices.layer,
  BunCrypto.layerSecureRandom,
  Layer.fresh(Client.layer),
);

/** The engine with its networks, over a connection to containerd that is already made. */
export const layerOver = <E>(
  options: Options,
  connect: Effect.Effect<Grpc.Connection, E, Scope.Scope | Layer.Success<typeof platform>>,
) =>
  Engine.layer.pipe(
    Layer.provideMerge(ContainerdEngine.layer(options, connect)),
    Layer.provide(Layer.merge(networks(options), CgroupMetrics.layer)),
    Layer.provide(Host.layer()),
    Layer.provide(platform),
  );

export const layer = (options: Options) =>
  layerOver(options, Grpc.connect(options.socketPath ?? Grpc.DEFAULT_SOCKET));
