import * as Crypto from "@alloco/core/crypto/Crypto.ts";
import type * as Lease from "@alloco/core/locks/Lease.ts";
import type { Locks } from "@alloco/core/locks/LockOrder.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";

import type { HostShape } from "../../host/Host.ts";
import * as HostLock from "../../host/HostLock.ts";
import * as ProjectQuota from "../../host/ProjectQuota.ts";
import * as Policy from "../ContainerPolicy.ts";
import {
  EngineBadRequest,
  EngineConflict,
  EngineError,
  type EngineFailure,
} from "../EngineErrors.ts";
import { ContainerId, type EngineShape } from "../EngineTypes.ts";
import { backendSpec } from "../VolumePresence.ts";
import { Containers, RuncOptions } from "./ContainerdMessages.ts";
import * as Restarts from "./ContainerdRestarts.ts";
import type * as Volumes from "./ContainerdVolumes.ts";
import * as Records from "./ContainerExtensionCodecs.ts";
import type * as EtcFiles from "./EtcFiles.ts";
import type { Connection, LeaseId } from "./Grpc.ts";
import * as Healthcheck from "./Healthcheck.ts";
import type * as Images from "./Images.ts";
import { withLease } from "./Leases.ts";
import type * as LogTargets from "./LogTargets.ts";
import * as OciSpec from "./OciSpec.ts";
import * as Signals from "./Signals.ts";
import * as Snapshots from "./Snapshots.ts";
import * as UserNamespace from "./UserNamespace.ts";

const operation = "create container";
export const RUNTIME = "io.containerd.runc.v2";
const HOST_ETC = Arr.map(["/etc/hosts", "/etc/resolv.conf"], (path) => ({
  source: path,
  target: path,
  readOnly: true,
}));
/** Keeps the snapshot it names from containerd's garbage collector while the container exists. */
const VIEW_LABEL = `containerd.io/gc.ref.snapshot.${Snapshots.SNAPSHOTTER}`;

const inOrder = { concurrency: 1 } as const;

export const make = (dependencies: {
  readonly node: Policy.NodeContext;
  readonly architecture: string;
  readonly initPath: string;
  readonly connection: Pick<Connection, "call">;
  readonly host: Pick<HostShape, "acquireStoreLock">;
  readonly creating: Lease.Mutex<typeof Locks.containerCreate>;
  readonly everyContainer: Effect.Effect<
    ReadonlyArray<{ readonly id: ContainerId; readonly created: Records.Created }>,
    EngineFailure
  >;
  readonly images: Pick<ReturnType<typeof Images.make>, "resolve">;
  readonly snapshots: ReturnType<typeof Snapshots.makeLimited>;
  readonly volumes: Pick<ReturnType<typeof Volumes.make>, "locate">;
  readonly etc: Pick<ReturnType<typeof EtcFiles.make>, "mountsOf">;
  readonly logPathOf: (id: string) => string;
  readonly logTargets: Pick<ReturnType<typeof LogTargets.make>, "write">;
}): EngineShape["createContainer"] => {
  const { node, connection, images, snapshots } = dependencies;
  const refused = (detail: string) => EngineBadRequest.make({ operation, detail });

  /** What only this container may have. The caller holds the lock until the container exists. */
  const reserve = Effect.fnUntraced(function* (resolved: Policy.Resolved) {
    const existing = yield* dependencies.everyContainer;
    const namesake = existing.find(({ created }) => created.name === resolved.name);
    if (namesake !== undefined) {
      const detail = `The name ${resolved.name} is in use by container ${namesake.id}.`;
      return yield* EngineConflict.make({ operation, detail });
    }
    const projects = existing.flatMap(({ created }) => created.projectId ?? []);
    const projectId = ProjectQuota.lowestFree(
      Arr.sort(projects, Order.Number),
      ProjectQuota.FIRST_PROJECT.rootfs,
    );
    if (!UserNamespace.mapsUsers(resolved)) return { projectId, hostBase: null };
    const bases = existing.flatMap(({ created }) => created.hostBase ?? []);
    const hostBase = Option.getOrNull(UserNamespace.free(bases));
    if (hostBase !== null) return { projectId, hostBase };
    const detail = "Every range of host user IDs is in use. Remove unused containers.";
    return yield* EngineError.make({ operation, detail });
  });

  const check = Effect.fnUntraced(function* (
    resolved: Policy.Resolved,
    image: Effect.Success<ReturnType<typeof images.resolve>>,
  ) {
    const { process, user, groups } = resolved;
    if (OciSpec.argsOf(process, image.config).length === 0) {
      return yield* refused(`The image ${resolved.image} has no command. Set one.`);
    }
    if (Object.keys(process.env).some((name) => name === "" || name.includes("="))) {
      return yield* refused("An environment variable has no valid name.");
    }
    const outside = [user.uid, user.gid, ...groups].find(
      (id) => id < 0 || id > UserNamespace.LAST_ID,
    );
    if (UserNamespace.mapsUsers(resolved) && outside !== undefined) {
      return yield* refused(
        `The user or group ID ${outside} is out of range. Use one from 0 to ${UserNamespace.LAST_ID}.`,
      );
    }
    const stopSignal = process.stopSignal ?? image.config.StopSignal ?? "TERM";
    yield* Signals.parse(operation, stopSignal);
    return stopSignal;
  });

  const create = Effect.fnUntraced(function* (resolved: Policy.Resolved) {
    const { network, mounts } = resolved;
    const image = yield* images.resolve(operation, resolved.image);
    const stopSignal = yield* check(resolved, image);
    const hostMounts = mounts.filter(({ kind }) => kind !== "image");
    const imageMounts = mounts.filter(({ kind }) => kind === "image");
    const located = yield* Effect.forEach(
      hostMounts,
      Effect.fnUntraced(function* ({ kind, source, target, readOnly }) {
        if (kind === "bind") return { source, name: null, target, readOnly };
        const path = yield* dependencies.volumes.locate(operation, source);
        return { source: path, name: source, target, readOnly };
      }),
      inOrder,
    );
    const id = ContainerId.make(Crypto.randomHex(32));
    const views = yield* Effect.forEach(
      imageMounts,
      ({ source, target }, index) =>
        Effect.map(images.resolve(operation, source), ({ chainId }) => ({
          key: `${id}-${index}`,
          target,
          chainId,
        })),
      inOrder,
    );

    const register = Effect.fnUntraced(function* (lease: LeaseId) {
      const { hostBase, projectId } = yield* reserve(resolved);
      const limitedBy = yield* snapshots.prepare(operation, lease, {
        id,
        chainId: image.chainId,
        hostBase,
        projectId,
        bytes: resolved.rootfs.bytes,
      });
      const layers = yield* Effect.forEach(
        views,
        ({ target, ...view }) =>
          Effect.map(snapshots.view(operation, lease, view), (mount) => ({ ...mount, target })),
        inOrder,
      );
      const isAlways = resolved.restart === "always";
      const created: Records.Created = {
        name: resolved.name,
        image: resolved.image,
        stopSignal,
        console: resolved.console,
        healthcheck:
          resolved.imageHealthcheck && Healthcheck.planOf(image.config.Healthcheck) !== null
            ? (image.config.Healthcheck ?? null)
            : null,
        restart: resolved.restart,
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
          ...Arr.map(located, ({ target, ...mount }) => ({
            ...mount,
            type: mount.name === null ? "bind" : "volume",
            destination: target,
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
      };
      const oci = OciSpec.make({
        id,
        resolved,
        image: image.config,
        mounts: located,
        etc: network.mode === "host" ? HOST_ETC : dependencies.etc.mountsOf(id),
        images: layers,
        hostBase,
        initPath: dependencies.initPath,
        architecture: dependencies.architecture,
      });
      const container = {
        id,
        labels: {
          ...resolved.labels,
          ...(isAlways ? Restarts.labelsFor(dependencies.logPathOf(id), "always") : {}),
          ...Object.fromEntries(views.map(({ key }, index) => [`${VIEW_LABEL}/${index}`, key])),
        },
        image: image.name,
        runtime: {
          name: RUNTIME,
          options: RuncOptions.pack(
            hostBase === null ? {} : { io_uid: hostBase, io_gid: hostBase },
          ),
        },
        spec: yield* Records.packSpec(operation, oci),
        snapshotter: Snapshots.SNAPSHOTTER,
        snapshot_key: id,
        extensions: { [Records.CREATED]: yield* Records.created.pack(operation, created) },
      };
      yield* connection.call(Containers.Create, { container }, { operation, lease });
      return { id, labels: resolved.labels, output: created.output };
    });
    // Under the lock, so that a repair of the log targets does not take this one for a stale one.
    const made = Effect.tap(withLease(connection, operation, register), (container) =>
      Effect.catch(dependencies.logTargets.write(container), (error) =>
        Effect.logWarning("log shippers cannot find a container's log", { id, error }),
      ),
    );
    yield* dependencies.creating
      .use(HostLock.exclusively(dependencies.host, "containerIds")(made))
      .pipe(
        Effect.catchTags({
          LockHeld: ({ message }) => EngineError.make({ operation, detail: message }),
          HostFsError: ({ message }) => EngineError.make({ operation, detail: message }),
        }),
      );
    return id;
  });

  return Effect.fn("Engine.createContainer")(function* (given) {
    const spec = yield* backendSpec(node.installation, given);
    const refusal = Policy.refusalOf(spec);
    if (refusal !== undefined) return yield* refused(refusal);
    return yield* create(Policy.resolve(spec, node));
  });
};
