import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import type * as NetErrors from "../../net/NetworkErrors.ts";
import type { NetworkRuntime } from "../../net/NetworkRuntime.ts";
import type * as Topology from "../../net/Topology.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
} from "../EngineErrors.ts";
import {
  ContainerId,
  type EngineShape,
  NetworkId,
  type NetworkInspect,
  type PortBinding,
} from "../EngineTypes.ts";
import { carries, isOwned, Label } from "../Labels.ts";
import type { Created } from "./ContainerExtensionCodecs.ts";
import * as JsonFile from "./JsonFile.ts";

const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

const Stored = Schema.Struct({
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  ipv4: Schema.String,
  ipv6: Schema.NullOr(Schema.String),
});
type Stored = typeof Stored.Type;
const file = JsonFile.make(Stored);

type Shape = Pick<
  EngineShape,
  "createNetwork" | "inspectNetwork" | "listNetworks" | "removeNetwork"
>;

type NetFailure =
  | NetErrors.HostFailure
  | NetErrors.InvalidNetwork
  | NetErrors.SubnetTaken
  | NetErrors.SubnetExhausted
  | NetErrors.AddressRefused
  | NetErrors.PortTaken
  | NetErrors.NetworkNotFound
  | NetErrors.NetworkInUse
  | NetErrors.NotAttached;

const failureOf =
  (operation: string) =>
  (error: NetFailure): EngineFailure => {
    const detail = error.message;
    switch (error._tag) {
      case "InvalidNetwork":
        return EngineBadRequest.make({ operation, detail });
      case "SubnetTaken":
      case "SubnetExhausted":
      case "AddressRefused":
      case "PortTaken":
      case "NetworkInUse":
      case "NotAttached":
        return EngineConflict.make({ operation, detail });
      case "NetworkNotFound":
        return EngineNotFound.make({ operation, kind: "network", id: error.network });
      case "NetworkCommandFailed":
      case "NetworkStateFailed":
      case "DnsListenFailed":
      case "NamespaceRefused":
      case "LocalRuleAmbiguous":
      case "RollbackFailed":
        return EngineError.make({ operation, detail });
    }
  };

/**
 * Networks with a record on disk. The bridges end with the boot, so a container's start makes its
 * network's again from the record.
 */
export const make = (dependencies: {
  readonly fs: FileSystem.FileSystem;
  readonly dir: string;
  readonly installation: string;
  readonly runtime: NetworkRuntime["Service"];
}) => {
  const { fs, dir, installation, runtime } = dependencies;
  const recordOf = (name: string) => `${dir}/${name}.json`;

  const failed = (operation: string) => (error: PlatformError.PlatformError | Schema.SchemaError) =>
    EngineError.make({ operation, detail: error.message });

  const read = (operation: string, name: string) =>
    NAME.test(name)
      ? Effect.mapError(file.read(fs, recordOf(name)), failed(operation))
      : Effect.succeedNone;

  const find = Effect.fnUntraced(function* (operation: string, name: string) {
    const stored = yield* read(operation, name);
    if (Option.isNone(stored) || !isOwned("network", installation, stored.value.labels)) {
      return yield* EngineNotFound.make({ operation, kind: "network", id: name });
    }
    return stored.value;
  });

  const viewOf = (stored: Stored, endpoints: ReadonlyArray<Topology.Endpoint>): NetworkInspect => ({
    id: NetworkId.make(stored.name),
    name: stored.name,
    labels: stored.labels,
    subnets: stored.ipv6 === null ? [stored.ipv4] : [stored.ipv4, stored.ipv6],
    ipv6: stored.ipv6 !== null,
    containers: Arr.flatMap(endpoints, ({ network, container }) =>
      network === stored.name ? [ContainerId.make(container)] : [],
    ),
  });

  const ensure = (operation: string, { name, ipv4, ipv6 }: Stored) =>
    Effect.mapError(runtime.ensureNetwork({ key: name, ipv4, ipv6 }), failureOf(operation));

  const createNetwork: Shape["createNetwork"] = Effect.fn("Engine.createNetwork")(function* (spec) {
    const operation = "create network";
    const { name, kind, subnet, ipv6 } = spec;
    if (!NAME.test(name)) {
      return yield* EngineBadRequest.make({
        operation,
        detail: `The network name ${name} is not valid.`,
      });
    }
    const known = yield* read(operation, name);
    if (Option.isSome(known)) {
      return yield* EngineConflict.make({ operation, detail: `The network ${name} exists.` });
    }
    const stored: Stored = {
      name,
      labels: { ...spec.labels, [Label.installation]: installation, [Label.kind]: kind },
      ipv4: subnet,
      ipv6: ipv6?.subnet ?? null,
    };
    yield* ensure(operation, stored);
    yield* fs
      .makeDirectory(dir, { recursive: true, mode: PRIVATE_DIR })
      .pipe(
        Effect.andThen(file.write(fs, recordOf(name), stored)),
        Effect.mapError(failed(operation)),
      );
    return NetworkId.make(name);
  });

  const inspectNetwork: Shape["inspectNetwork"] = Effect.fn("Engine.inspectNetwork")(
    function* (id) {
      const stored = yield* find("inspect network", id);
      const { endpoints } = yield* runtime.topology;
      return viewOf(stored, endpoints);
    },
  );

  const listNetworks: Shape["listNetworks"] = Effect.fn("Engine.listNetworks")(function* (
    labels = {},
  ) {
    const operation = "list networks";
    const files = yield* Effect.mapError(JsonFile.names(fs, dir), failed(operation));
    const names = Arr.flatMap(files, (each) =>
      each.endsWith(".json") ? [each.slice(0, -".json".length)] : [],
    );
    const found = yield* Effect.forEach(names, (name) => read(operation, name), {
      concurrency: 8,
    });
    const { endpoints } = yield* runtime.topology;
    return Arr.map(
      Arr.filter(
        Arr.getSomes(found),
        (stored) =>
          isOwned("network", installation, stored.labels) && carries(stored.labels, labels),
      ),
      (stored) => viewOf(stored, endpoints),
    );
  });

  const removeNetwork: Shape["removeNetwork"] = Effect.fn("Engine.removeNetwork")(function* (id) {
    const operation = "remove network";
    const { name } = yield* find(operation, id);
    yield* Effect.mapError(runtime.removeNetwork(name), failureOf(operation));
    yield* Effect.mapError(fs.remove(recordOf(name), { force: true }), failed(operation));
  });

  const publicationsOf = (ports: ReadonlyArray<PortBinding>, hasIpv6: boolean) =>
    Arr.filter(ports, ({ hostIp }) => hasIpv6 || !hostIp.includes(":"));

  /** Opens the network a container joins. Returns what its `/etc/resolv.conf` reads. */
  const open = Effect.fnUntraced(function* (
    operation: string,
    network: NonNullable<Created["network"]>,
  ) {
    const stored = yield* find(operation, network.name);
    const { resolvConfPath } = yield* ensure(operation, stored);
    return yield* Effect.mapError(fs.readFileString(resolvConfPath), failed(operation));
  });

  /** Connects a container whose process exists and has not started. */
  const connect = Effect.fnUntraced(function* (
    operation: string,
    container: { readonly id: string; readonly pid: number; readonly created: Created },
    network: NonNullable<Created["network"]>,
  ) {
    const { id, pid, created } = container;
    const stored = yield* find(operation, network.name);
    return yield* Effect.mapError(
      runtime.attachPid(pid, {
        container: id,
        network: network.name,
        name: created.name,
        aliases: network.aliases,
        ...(network.ipv4 === null ? {} : { ipv4: network.ipv4 }),
        ipv4Only: network.ipv4Only,
        egress: "internet",
        ports: publicationsOf(created.ports, stored.ipv6 !== null),
      }),
      failureOf(operation),
    );
  });

  const disconnect = (operation: string, id: string) =>
    Effect.mapError(runtime.detach(id), failureOf(operation));

  const endpointOf = (id: string) =>
    Effect.map(runtime.topology, ({ endpoints }) =>
      endpoints.find(({ container }) => container === id),
    );

  const publish = Effect.fnUntraced(function* (
    operation: string,
    id: string,
    ports: ReadonlyArray<PortBinding>,
    replaces?: string,
  ) {
    const { networks, endpoints } = yield* runtime.topology;
    const key = endpoints.find(({ container }) => container === id)?.network;
    const hasIpv6 = networks.find((network) => network.key === key)?.subnet.ipv6 !== null;
    yield* Effect.mapError(
      runtime.publish(
        id,
        publicationsOf(ports, hasIpv6),
        replaces === undefined ? {} : { replaces },
      ),
      failureOf(operation),
    );
  });

  /** The containers with an address, running or not. */
  const attached = Effect.map(runtime.topology, ({ endpoints }) =>
    Arr.map(endpoints, ({ container }) => container),
  );

  return {
    createNetwork,
    inspectNetwork,
    listNetworks,
    removeNetwork,
    open,
    connect,
    disconnect,
    endpointOf,
    publish,
    attached,
  };
};
