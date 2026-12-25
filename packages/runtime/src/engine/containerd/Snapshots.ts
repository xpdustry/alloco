import { FileMode } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Str from "effect/String";

import type { QuotaUnavailable } from "../../host/HostErrors.ts";
import type { HostShape } from "../../host/HostResults.ts";
import * as Native from "../../host/Native.ts";
import { inodeCapOf } from "../../host/ProjectQuota.ts";
import { EngineError } from "../EngineErrors.ts";
import { type Mount, Snapshots } from "./ContainerdMessages.ts";
import type * as Grpc from "./Grpc.ts";
import * as UserNamespace from "./UserNamespace.ts";

export const SNAPSHOTTER = "overlayfs";

// `mount(2)` reads its options from one page.
const MAX_MOUNT_DATA = 4095;
const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });

interface RootfsLimit {
  readonly projectId: number;
  readonly bytes: number;
}

const optionOf = (mounts: ReadonlyArray<Mount>, name: string): string | undefined =>
  Arr.flatMap(mounts, ({ options }) => options)
    .find(Str.startsWith(`${name}=`))
    ?.slice(name.length + 1);

const keyOf = (key: string) => ({ snapshotter: SNAPSHOTTER, key });

/** Root filesystems with the host's own user IDs and no size limit. */
export const unlimited = (connection: Grpc.Connection) => ({
  prepare: (
    operation: string,
    lease: Grpc.LeaseId,
    { id, chainId }: { readonly id: string; readonly chainId: string },
  ) =>
    connection.call(
      Snapshots.Prepare,
      { ...keyOf(id), parent: chainId },
      { operation, lease, target: { kind: "image", id: chainId } },
    ),
  /** The host directories of an image's layers, the topmost first, for as long as `key` exists. */
  layers: (
    operation: string,
    lease: Grpc.LeaseId,
    { key, chainId }: { readonly key: string; readonly chainId: string },
  ) =>
    Effect.map(
      connection.call(
        Snapshots.View,
        { ...keyOf(key), parent: chainId },
        { operation, lease, target: { kind: "image", id: chainId } },
      ),
      ({ mounts }) => {
        const lower = optionOf(mounts, "lowerdir");
        // A single layer has nothing to overlay, so it is a bind mount.
        return lower === undefined ? Arr.map(mounts, ({ source }) => source) : lower.split(":");
      },
    ),
  mounts: (operation: string, id: string) =>
    Effect.map(
      connection.call(Snapshots.Mounts, keyOf(id), {
        operation,
        target: { kind: "container", id },
      }),
      ({ mounts }) => mounts,
    ),
  remove: (operation: string, id: string) =>
    connection
      .call(Snapshots.Remove, keyOf(id), { operation, target: { kind: "container", id } })
      .pipe(Effect.asVoid, Effect.catchTags({ EngineNotFound: () => Effect.void })),
});

export const make = (dependencies: {
  readonly connection: Grpc.Connection;
  readonly libc: Native.ContainerLibc;
  readonly host: Pick<HostShape, "setVolumeQuota">;
  readonly fs: FileSystem.FileSystem;
  /** Short on purpose: a layer's path here takes part in `MAX_MOUNT_DATA`. */
  readonly viewsDir: string;
}) => {
  const { connection, libc, host, fs, viewsDir } = dependencies;
  const { mounts } = unlimited(connection);

  /**
   * overlayfs copies a file up in `workdir` and renames it into `upperdir`. The kernel refuses that
   * rename with `EXDEV` between two projects, so both directories belong to the same one.
   */
  const limit = Effect.fnUntraced(function* (
    operation: string,
    found: ReadonlyArray<Mount>,
    { projectId, bytes }: RootfsLimit,
  ) {
    const quota = { projectId, bytesCap: bytes, inodesCap: inodeCapOf(bytes) };
    const dirs = [optionOf(found, "upperdir"), optionOf(found, "workdir")];
    yield* Effect.forEach(
      dirs,
      (dir) =>
        dir === undefined
          ? EngineError.make({ operation, detail: "the root filesystem has no writable layer" })
          : Effect.catchTags(host.setVolumeQuota(dir, quota), {
              QuotaError: (error) =>
                EngineError.make({
                  operation,
                  detail: `the root filesystem's quota failed: ${error.operation}: ${error.errno}`,
                }),
            }),
      { concurrency: 1, discard: true },
    );
  });

  const opened = (operation: string, dir: string) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const root = libc.openRoot(dir);
        return root.ok
          ? Effect.succeed(root.value)
          : EngineError.make({ operation, detail: `open ${dir}: ${Native.errnoName(root.errno)}` });
      }),
      (root) => Effect.sync(() => libc.close(root)),
    );

  const warnUnlimited = (id: string) => (error: QuotaUnavailable) =>
    Effect.as(
      Effect.logWarning("a container's root filesystem has no size limit", {
        id,
        reason: error.reason,
      }),
      null,
    );

  /** Returns the project the quota counts under; `null` when the storage has no project quotas. */
  const prepare = Effect.fn("Snapshots.prepare")(function* (
    operation: string,
    lease: Grpc.LeaseId,
    rootfs: {
      readonly id: string;
      readonly chainId: string;
      readonly hostBase: UserNamespace.HostBase | null;
      readonly limit: RootfsLimit;
    },
  ) {
    const { id, chainId, hostBase } = rootfs;
    const prepared = yield* connection.call(
      Snapshots.Prepare,
      {
        ...keyOf(id),
        parent: chainId,
        labels: hostBase === null ? {} : UserNamespace.snapshotLabels(hostBase),
      },
      { operation, lease, target: { kind: "image", id: chainId } },
    );
    return yield* limit(operation, prepared.mounts, rootfs.limit).pipe(
      Effect.as(rootfs.limit.projectId),
      Effect.catchTags({ QuotaUnavailable: warnUnlimited(id) }),
    );
  });

  const remove = Effect.fn("Snapshots.remove")(function* (
    operation: string,
    id: string,
    projectId: number | null,
  ) {
    const removed = connection.call(Snapshots.Remove, keyOf(id), {
      operation,
      target: { kind: "container", id },
    });
    const removedWithQuota = Effect.fnUntraced(function* (project: number) {
      const found = yield* mounts(operation, id);
      const upper = optionOf(found, "upperdir");
      if (upper === undefined) {
        return yield* EngineError.make({ operation, detail: `${id} has no writable layer` });
      }
      const storage = yield* opened(operation, upper);
      yield* removed;
      const cleared = libc.setProjectQuota(storage, project, { bytesCap: 0, inodesCap: 0 });
      if (!cleared.ok) {
        yield* Effect.logWarning("a removed container's quota remains", {
          id,
          projectId: project,
          errno: Native.errnoName(cleared.errno),
        });
      }
    }, Effect.scoped);
    yield* Effect.catchTags(
      projectId === null
        ? Effect.asVoid(removed)
        : Effect.uninterruptible(removedWithQuota(projectId)),
      { EngineNotFound: () => Effect.void },
    );
  });

  /** The mount's options, with a symlink in `links` for each layer. */
  const shortened = (operation: string, links: string, options: ReadonlyArray<string>) => {
    const shorten = Effect.fnUntraced(function* (option: string) {
      if (!option.startsWith("lowerdir=")) return option;
      const layers = option.slice("lowerdir=".length).split(":");
      const short = yield* Effect.forEach(
        layers,
        (layer, index) => Effect.as(fs.symlink(layer, `${links}/${index}`), `${links}/${index}`),
        { concurrency: 1 },
      );
      return `lowerdir=${Arr.join(short, ":")}`;
    });
    return Effect.mapError(Effect.forEach(options, shorten, { concurrency: 1 }), (error) =>
      EngineError.make({ operation, detail: error.message }),
    );
  };

  const fits = (options: ReadonlyArray<string>) => Arr.join(options, ",").length <= MAX_MOUNT_DATA;

  const linksOf = (key: string) =>
    `${viewsDir}/${key.slice(0, 12)}${key.slice(key.lastIndexOf("-"))}`;

  /** An image's layers for a container to mount, for as long as something refers to `key`. */
  const viewFor = Effect.fn("Snapshots.viewFor")(function* (
    operation: string,
    lease: Grpc.LeaseId,
    { key, chainId }: { readonly key: string; readonly chainId: string },
  ) {
    const { mounts: found } = yield* connection.call(
      Snapshots.View,
      { ...keyOf(key), parent: chainId },
      { operation, lease, target: { kind: "image", id: chainId } },
    );
    const mount = found[0];
    if (mount === undefined) {
      return yield* EngineError.make({ operation, detail: "containerd returned no mount" });
    }
    const options = Arr.filter(mount.options, (option) => option !== "ro");
    if (mount.type === "bind" || fits(options)) return { ...mount, options };
    const links = linksOf(key);
    yield* Effect.mapError(
      fs.makeDirectory(links, { recursive: true, mode: PRIVATE_DIR }),
      (error) => EngineError.make({ operation, detail: error.message }),
    );
    return { ...mount, options: yield* shortened(operation, links, options) };
  });

  const removeView = Effect.fnUntraced(function* (operation: string, key: string) {
    yield* connection
      .call(Snapshots.Remove, keyOf(key), { operation, target: { kind: "container", id: key } })
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.void }));
    yield* Effect.mapError(fs.remove(linksOf(key), { recursive: true, force: true }), (error) =>
      EngineError.make({ operation, detail: error.message }),
    );
  });

  return { prepare, mounts, remove, viewFor, removeView };
};
