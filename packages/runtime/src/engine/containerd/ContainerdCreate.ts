import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import type * as Lease from "@alloco/core/locks/Lease.ts";
import type { Locks } from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";

import * as HostLock from "../../host/HostLock.ts";
import type { HostShape } from "../../host/HostResults.ts";
import * as ProjectQuota from "../../host/ProjectQuota.ts";
import * as Policy from "../ContainerPolicy.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
} from "../EngineErrors.ts";
import { ContainerId, type EngineShape } from "../EngineTypes.ts";
import { createRefusal } from "../Hardening.ts";
import { backendSpec } from "../VolumePresence.ts";
import { Containers, RuncOptions } from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import type * as Volumes from "./ContainerdVolumes.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import type * as EtcFiles from "./EtcFiles.ts";
import type * as Grpc from "./Grpc.ts";
import * as Healthcheck from "./Healthcheck.ts";
import type * as Images from "./Images.ts";
import { withLease } from "./Leases.ts";
import * as LogTargets from "./LogTargets.ts";
import * as OciSpec from "./OciSpec.ts";
import * as Signals from "./Signals.ts";
import * as Snapshots from "./Snapshots.ts";
import * as UserNamespace from "./UserNamespace.ts";

const operation = "create container";
const RUNTIME = "io.containerd.runc.v2";
const HOST_ETC = Arr.map(["/etc/hosts", "/etc/resolv.conf"], (path) => ({
  source: path,
  target: path,
  readOnly: true,
}));
/** Keeps the snapshot it names from containerd's garbage collector while the container exists. */
const VIEW_LABEL = `containerd.io/gc.ref.snapshot.${Snapshots.SNAPSHOTTER}`;

export const make = ({
  node,
  architecture,
  initPath,
  connection,
  host,
  creating,
  everyContainer,
  images,
  snapshots,
  locateVolume,
  mountsOf,
  logPathOf,
  writeLogTarget,
}: {
  readonly node: Policy.NodeContext;
  readonly architecture: string;
  readonly initPath: string;
  readonly connection: Grpc.Connection;
  readonly host: Pick<HostShape, "acquireStoreLock">;
  readonly creating: Lease.Mutex<typeof Locks.containerCreate>;
  readonly everyContainer: (
    operation: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly id: ContainerId; readonly created: Records.Created }>,
    EngineFailure
  >;
  readonly images: ReturnType<typeof Images.make>;
  readonly snapshots: ReturnType<typeof Snapshots.make>;
  readonly locateVolume: ReturnType<typeof Volumes.make>["locate"];
  readonly mountsOf: ReturnType<typeof EtcFiles.make>["mountsOf"];
  readonly logPathOf: (id: string) => string;
  readonly writeLogTarget: ReturnType<typeof LogTargets.make>["write"];
}): EngineShape["createContainer"] => {
  const hostMountOf = Effect.fnUntraced(function* (mount: Policy.ResolvedMount) {
    const { kind, source, target, readOnly } = mount;
    const isVolume = kind === "volume";
    return {
      source: isVolume ? yield* locateVolume(operation, source) : source,
      name: isVolume ? source : null,
      target,
      readOnly,
    };
  });

  const invalid = (resolved: Policy.Resolved, image: Images.Resolved): string | undefined => {
    if (OciSpec.argsOf(resolved.process, image.config).length === 0) {
      return `The image ${resolved.image} has no command. Set one.`;
    }
    const isNamed = (name: string) => name !== "" && !name.includes("=");
    if (!Object.keys(resolved.process.env).every(isNamed)) {
      return "An environment variable has no valid name.";
    }
    return undefined;
  };

  const reserve = Effect.fnUntraced(function* (resolved: Policy.Resolved) {
    const existing = yield* everyContainer(operation);
    const namesake = Arr.findFirst(existing, ({ created }) => created.name === resolved.name);
    if (Option.isSome(namesake)) {
      return yield* EngineConflict.make({
        operation,
        detail: `The name ${resolved.name} is in use by container ${namesake.value.id}.`,
      });
    }
    const projectId = ProjectQuota.lowestFree(
      Arr.sort(
        Arr.flatMap(existing, ({ created }) =>
          created.projectId === null ? [] : [created.projectId],
        ),
        Order.Number,
      ),
      ProjectQuota.FIRST_PROJECT.rootfs,
    );
    if (!UserNamespace.mapsUsers(resolved)) return { projectId, hostBase: null };
    const hostBase = UserNamespace.free(
      Arr.flatMap(existing, ({ created }) => (created.hostBase === null ? [] : [created.hostBase])),
    );
    return Option.isSome(hostBase)
      ? { projectId, hostBase: hostBase.value }
      : yield* EngineError.make({
          operation,
          detail: "Every range of host user IDs is in use. Remove unused containers.",
        });
  });

  return Effect.fn("Engine.createContainer")(function* (given) {
    const spec = yield* backendSpec(node.installation, given);
    const refusal = createRefusal(spec);
    if (refusal !== undefined) {
      return yield* EngineBadRequest.make({ operation, detail: refusal });
    }
    const resolved = Policy.resolve(spec, node);
    const image = yield* images.resolve(operation, resolved.image);
    const problem = invalid(resolved, image);
    if (problem !== undefined) {
      return yield* EngineBadRequest.make({ operation, detail: problem });
    }
    const imageMounts = Arr.filter(resolved.mounts, ({ kind }) => kind === "image");
    const hostMounts = Arr.filter(resolved.mounts, ({ kind }) => kind !== "image");
    const mounts = yield* Effect.forEach(hostMounts, hostMountOf, {
      concurrency: 1,
    });
    const mountedImages = yield* Effect.forEach(
      imageMounts,
      ({ source, target }) =>
        Effect.map(images.resolve(operation, source), ({ chainId }) => ({ target, chainId })),
      { concurrency: 1 },
    );
    const stopSignal = resolved.process.stopSignal ?? image.config.StopSignal ?? "TERM";
    yield* Signals.parse(operation, stopSignal);

    const outside = UserNamespace.outside([
      resolved.user.uid,
      resolved.user.gid,
      ...resolved.groups,
    ]);
    if (UserNamespace.mapsUsers(resolved) && outside !== undefined) {
      return yield* EngineBadRequest.make({
        operation,
        detail: `The user or group ID ${outside} is out of range. Use one from 0 to ${UserNamespace.LAST_ID}.`,
      });
    }

    return yield* creating.use(
      Effect.gen(function* () {
        const { hostBase, projectId } = yield* reserve(resolved);
        const id = ContainerId.make(Crypto.randomHex(32));
        const { network } = resolved;
        const views = Arr.map(mountedImages, (mount, index) => ({
          ...mount,
          key: `${id}-${index}`,
        }));
        const runc = yield* Effect.fromResult(
          RuncOptions.encode(hostBase === null ? {} : { io_uid: hostBase, io_gid: hostBase }),
        ).pipe(Effect.mapError((error) => EngineError.make({ operation, detail: error.message })));
        const isAlways = resolved.restart === "always";
        const register = Effect.fnUntraced(function* (lease: Grpc.LeaseId) {
          const limitedBy = yield* snapshots.prepare(operation, lease, {
            id,
            chainId: image.chainId,
            hostBase,
            limit: { projectId, bytes: resolved.rootfs.bytes },
          });
          const oci = OciSpec.make({
            id,
            resolved,
            image: image.config,
            mounts,
            etc: network.mode === "host" ? HOST_ETC : mountsOf(id),
            images: yield* Effect.forEach(
              views,
              ({ target, key, chainId }) =>
                Effect.map(snapshots.viewFor(operation, lease, { key, chainId }), (mount) => ({
                  ...mount,
                  target,
                })),
              { concurrency: 1 },
            ),
            hostBase,
            initPath,
            architecture,
          });
          const created = yield* Records.created.pack(operation, {
            name: resolved.name,
            stopSignal,
            console: resolved.console,
            healthcheck: resolved.imageHealthcheck
              ? Healthcheck.enabled(image.config.Healthcheck)
              : null,
            restart: resolved.restart,
            image: resolved.image,
            output: isAlways ? "file" : resolved.output,
            network:
              network.mode === "bridge"
                ? {
                    name: network.network,
                    ipv4: network.ipv4Address ?? null,
                    aliases: network.aliases ?? [],
                    ipv4Only: resolved.ipv4Only,
                  }
                : null,
            ports: resolved.ports,
            views: Arr.map(views, ({ key }) => key),
            mounts: [
              ...Arr.map(mounts, ({ name, source, target, readOnly }) => ({
                type: name === null ? "bind" : "volume",
                name,
                source,
                destination: target,
                readOnly,
              })),
              ...Arr.map(imageMounts, ({ source, target }) => ({
                type: "image",
                name: null,
                source,
                destination: target,
                readOnly: true,
              })),
            ],
            hostBase,
            projectId: limitedBy,
            secrets: Arr.map(resolved.secrets, Redacted.value),
          });
          const container = {
            id,
            labels: {
              ...resolved.labels,
              ...(isAlways ? Restarts.labelsFor(logPathOf(id), "always") : {}),
              ...Record.fromEntries(
                Arr.map(views, ({ key }, index) => [`${VIEW_LABEL}/${index}`, key] as const),
              ),
            },
            image: image.name,
            runtime: {
              name: RUNTIME,
              options: { type_url: RuncOptions.typeName, value: runc },
            },
            spec: yield* Records.spec.pack(operation, oci),
            snapshotter: Snapshots.SNAPSHOTTER,
            snapshot_key: id,
            extensions: { [Records.CREATED]: created },
          };
          yield* connection.call(Containers.Create, { container }, { operation, lease });
        });
        yield* withLease(connection, operation, register);
        const target = LogTargets.ofContainer(id, resolved.labels);
        if (Option.isSome(target) && (isAlways || resolved.output === "logged")) {
          yield* writeLogTarget(target.value).pipe(
            Effect.catch((error) =>
              Effect.logWarning("log shippers cannot find a container's log", { id, error }),
            ),
          );
        }
        return id;
      }).pipe(
        HostLock.exclusively(host, "containerIds"),
        Effect.catchTags({
          LockHeld: ({ message }) => EngineError.make({ operation, detail: message }),
          HostFsError: ({ message }) => EngineError.make({ operation, detail: message }),
        }),
      ),
    );
  });
};
