import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as NetErrors from "../../net/NetworkErrors.ts";
import type { NetFailure, NetworkRuntime } from "../../net/NetworkRuntime.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
  failedAs,
} from "../EngineErrors.ts";
import { ContainerId, type EngineShape, NetworkId, type NetworkInspect } from "../EngineTypes.ts";
import { Label } from "../Labels.ts";
import type { Created } from "./ContainerExtensionCodecs.ts";
import * as JsonFile from "./JsonFile.ts";

const Stored = Schema.Struct({
  name: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  ipv4: Schema.String,
  ipv6: Schema.NullOr(Schema.String),
});
type Stored = typeof Stored.Type;

type Shape = Pick<
  EngineShape,
  "createNetwork" | "inspectNetwork" | "listNetworks" | "removeNetwork"
>;

const failureOf =
  (operation: string) =>
  (error: NetFailure): EngineFailure => {
    const detail = error.message;
    switch (error._tag) {
      case "InvalidNetwork":
        return EngineBadRequest.make({ operation, detail });
      case "NetworkConflict":
        return EngineConflict.make({ operation, detail });
      case "NetworkNotFound":
        return EngineNotFound.make({ operation, kind: "network", id: error.network });
      case "NetworkFailed":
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
  const store = JsonFile.store({
    fs,
    schema: Stored,
    kind: "network",
    installation,
    dir,
    fileOf: (name) => `${name}.json`,
    nameOf: (entry) => (entry.endsWith(".json") ? entry.slice(0, -".json".length) : ""),
  });
  const endpoints = Effect.map(runtime.topology, (topology) => topology.endpoints);

  const viewOf = ({ name, labels, ipv4, ipv6 }: Stored) =>
    Effect.map(endpoints, (all): NetworkInspect => ({
      id: NetworkId.make(name),
      name,
      labels,
      subnets: ipv6 === null ? [ipv4] : [ipv4, ipv6],
      ipv6: ipv6 !== null,
      containers: Arr.map(
        Arr.filter(all, ({ network }) => network === name),
        ({ container }) => ContainerId.make(container),
      ),
    }));

  const createNetwork: Shape["createNetwork"] = Effect.fn("Engine.createNetwork")(function* (spec) {
    const operation = "create network";
    const { name, kind, subnet: ipv4, ipv6: { subnet: ipv6 } = { subnet: null } } = spec;
    if (!JsonFile.isName(name)) {
      const detail = `The network name ${name} is not valid.`;
      return yield* EngineBadRequest.make({ operation, detail });
    }
    const known = yield* store.read(operation, name);
    if (Option.isSome(known)) {
      return yield* EngineConflict.make({ operation, detail: `The network ${name} exists.` });
    }
    const labels = { ...spec.labels, [Label.installation]: installation, [Label.kind]: kind };
    const record = fs.makeDirectory(dir, { recursive: true, mode: JsonFile.PRIVATE_DIR }).pipe(
      Effect.andThen(store.write({ name, labels, ipv4, ipv6 })),
      Effect.mapError(({ message }) =>
        NetErrors.NetworkFailed.make({ step: `Writing ${store.pathOf(name)}`, detail: message }),
      ),
    );
    yield* Effect.mapError(
      runtime.ensureNetwork({ key: name, ipv4, ipv6 }, record),
      failureOf(operation),
    );
    return NetworkId.make(name);
  });

  const inspectNetwork: Shape["inspectNetwork"] = (id) =>
    Effect.flatMap(store.find("inspect network", id), viewOf);

  const listNetworks: Shape["listNetworks"] = (labels = {}) =>
    Effect.flatMap(store.list("list networks", labels), (found) =>
      Effect.forEach(found, viewOf, { concurrency: 8 }),
    );

  const removeNetwork: Shape["removeNetwork"] = Effect.fn("Engine.removeNetwork")(function* (id) {
    const operation = "remove network";
    const { name } = yield* store.find(operation, id);
    yield* Effect.mapError(runtime.removeNetwork(name), failureOf(operation));
    yield* Effect.mapError(fs.remove(store.pathOf(name), { force: true }), failedAs(operation));
  });

  /** Opens the network a container joins. Returns what its `/etc/resolv.conf` reads. */
  const open = Effect.fnUntraced(function* (operation: string, network: string) {
    const { ipv4, ipv6 } = yield* store.find(operation, network);
    const resolvConfPath = yield* Effect.mapError(
      runtime.ensureNetwork({ key: network, ipv4, ipv6 }),
      failureOf(operation),
    );
    return yield* Effect.mapError(fs.readFileString(resolvConfPath), failedAs(operation));
  });

  /** Connects a container whose process exists and has not started. */
  const connect = Effect.fnUntraced(function* (
    operation: string,
    { id, pid, created }: { readonly id: string; readonly pid: number; readonly created: Created },
    network: NonNullable<Created["network"]>,
  ) {
    const { ipv6 } = yield* store.find(operation, network.name);
    return yield* Effect.mapError(
      runtime.attachPid(pid, {
        container: id,
        network: network.name,
        name: created.name,
        aliases: network.aliases,
        ...(network.ipv4 === null ? {} : { ipv4: network.ipv4 }),
        ipv4Only: network.ipv4Only,
        ports: Arr.filter(created.ports, ({ hostIp }) => ipv6 !== null || !hostIp.includes(":")),
      }),
      failureOf(operation),
    );
  });

  const disconnect = (operation: string, id: string) =>
    Effect.mapError(runtime.detach(id), failureOf(operation));

  return {
    createNetwork,
    inspectNetwork,
    listNetworks,
    removeNetwork,
    open,
    connect,
    disconnect,
    /** The addresses of containers, running or not. */
    endpoints,
  };
};
