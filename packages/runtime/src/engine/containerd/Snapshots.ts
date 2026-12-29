import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import type { HostShape } from "../../host/Host.ts";
import * as Native from "../../host/Native.ts";
import { inodeCapOf } from "../../host/ProjectQuota.ts";
import { EngineError, failedAs } from "../EngineErrors.ts";
import * as Api from "./ContainerdMessages.ts";
import { aboutContainer, type Connection, type LeaseId } from "./Grpc.ts";
import { orWhenMissing } from "./JsonFile.ts";
import * as UserNamespace from "./UserNamespace.ts";

export const SNAPSHOTTER = "overlayfs";

// `mount(2)` reads its options from one page.
const MAX_MOUNT_DATA = 4095;

const optionOf = (mounts: ReadonlyArray<Api.Mount>, name: string): string | undefined =>
  mounts
    .flatMap(({ options }) => options)
    .find((option) => option.startsWith(`${name}=`))
    ?.slice(name.length + 1);

const keyOf = (key: string) => ({ snapshotter: SNAPSHOTTER, key });

/** Root filesystems and views of images, as containerd keeps them. */
export const make = ({ call }: Pick<Connection, "call">) => {
  const mounts = (operation: string, id: string) =>
    Effect.map(
      call(Api.Snapshots.Mounts, keyOf(id), aboutContainer(operation, id)),
      (found) => found.mounts,
    );

  const from =
    (method: typeof Api.Snapshots.Prepare) =>
    (
      operation: string,
      lease: LeaseId,
      {
        key,
        chainId,
        labels = {},
      }: {
        readonly key: string;
        readonly chainId: string;
        readonly labels?: Readonly<Record<string, string>>;
      },
    ) =>
      Effect.map(
        call(
          method,
          { ...keyOf(key), parent: chainId, labels },
          { operation, lease, target: { kind: "image", id: chainId } },
        ),
        (made) => made.mounts,
      );

  const remove = (operation: string, key: string) =>
    call(Api.Snapshots.Remove, keyOf(key), aboutContainer(operation, key)).pipe(
      Effect.asVoid,
      Effect.catchTags({ EngineNotFound: () => Effect.void }),
    );

  return {
    mounts,
    prepare: from(Api.Snapshots.Prepare),
    view: from(Api.Snapshots.View),
    remove,
  };
};

/** The host directories of an image's layers, the topmost first. */
export const layersOf = (view: ReadonlyArray<Api.Mount>): ReadonlyArray<string> =>
  // A single layer has nothing to overlay, so it is a bind mount.
  optionOf(view, "lowerdir")?.split(":") ?? view.map(({ source }) => source);

/** Those of containers, whose size has a limit. */
export const makeLimited = (dependencies: {
  readonly connection: Pick<Connection, "call">;
  readonly libc: Native.ContainerLibc;
  readonly host: Pick<HostShape, "setVolumeQuota">;
  readonly fs: FileSystem.FileSystem;
  /** Where to make a short path to all layers. */
  readonly link: string;
}) => {
  const { connection, libc, host, fs, link } = dependencies;
  const snapshots = make(connection);

  /** Returns the project the quota counts under; `null` when the storage has no project quotas. */
  const prepare = Effect.fn("Snapshots.prepare")(function* (
    operation: string,
    lease: LeaseId,
    rootfs: {
      readonly id: string;
      readonly chainId: string;
      readonly hostBase: UserNamespace.HostBase | null;
      readonly projectId: number;
      readonly bytes: number;
    },
  ) {
    const { id, chainId, hostBase, projectId, bytes } = rootfs;
    const labels = UserNamespace.snapshotLabels(hostBase);
    const made = yield* snapshots.prepare(operation, lease, { key: id, chainId, labels });
    // overlayfs copies a file up in `workdir` and renames it into `upperdir`. The kernel refuses that
    // rename with `EXDEV` between two projects, so both directories belong to the same one.
    const limit = Effect.fnUntraced(function* (name: "upperdir" | "workdir") {
      const dir = optionOf(made, name);
      if (dir === undefined) {
        const detail = "the root filesystem has no writable layer";
        return yield* EngineError.make({ operation, detail });
      }
      yield* host.setVolumeQuota(dir, {
        projectId,
        bytesCap: bytes,
        inodesCap: inodeCapOf(bytes),
      });
    });
    return yield* Effect.andThen(limit("upperdir"), limit("workdir")).pipe(
      Effect.as(projectId),
      Effect.catchTags({
        QuotaError: (error) =>
          EngineError.make({
            operation,
            detail: `the root filesystem's quota failed: ${error.operation}: ${error.errno}`,
          }),
        QuotaUnavailable: ({ reason }) =>
          Effect.as(
            Effect.logWarning("a container's root filesystem has no size limit", { id, reason }),
            null,
          ),
      }),
    );
  });

  /** Holds the storage open, since the quota can only be lifted once its directory is gone. */
  const removeWithQuota = Effect.fnUntraced(function* (
    operation: string,
    id: string,
    projectId: number,
  ) {
    const mounts = yield* snapshots.mounts(operation, id);
    const upper = optionOf(mounts, "upperdir");
    if (upper === undefined) {
      return yield* EngineError.make({ operation, detail: `${id} has no writable layer` });
    }
    const storage = yield* Effect.acquireRelease(
      Effect.suspend(() => {
        const root = libc.openRoot(upper);
        const detail = root.ok ? "" : `open ${upper}: ${Native.errnoName(root.errno)}`;
        return root.ok ? Effect.succeed(root.value) : EngineError.make({ operation, detail });
      }),
      (root) => Effect.sync(() => libc.close(root)),
    );
    yield* snapshots.remove(operation, id);
    const cleared = libc.setProjectQuota(storage, projectId, { bytesCap: 0, inodesCap: 0 });
    if (cleared.ok) return;
    const errno = Native.errnoName(cleared.errno);
    yield* Effect.logWarning("a removed container's quota remains", { id, projectId, errno });
  }, Effect.scoped);

  const remove = (operation: string, id: string, projectId: number | null) =>
    projectId === null
      ? snapshots.remove(operation, id)
      : removeWithQuota(operation, id, projectId).pipe(
          Effect.uninterruptible,
          Effect.catchTags({ EngineNotFound: () => Effect.void }),
        );

  /**
   * An image's layers for a container to mount, for as long as something refers to `key`. Many
   * layers only fit in the mount's options with a symlink instead of the path they all begin with.
   */
  const view = Effect.fn("Snapshots.view")(function* (
    operation: string,
    lease: LeaseId,
    image: { readonly key: string; readonly chainId: string },
  ) {
    const [mount] = yield* snapshots.view(operation, lease, image);
    if (mount === undefined) {
      return yield* EngineError.make({ operation, detail: "containerd returned no mount" });
    }
    const options = mount.options.filter((option) => option !== "ro");
    const [root] = /^.*\/snapshots(?=\/)/u.exec(layersOf([mount])[0] ?? "") ?? [];
    if (options.join().length <= MAX_MOUNT_DATA || root === undefined) return { ...mount, options };
    yield* fs.readLink(link).pipe(
      orWhenMissing(null),
      Effect.flatMap((target) => (target === null ? fs.symlink(root, link) : Effect.void)),
      Effect.mapError(failedAs(operation)),
    );
    const short = options.map((option) => option.replaceAll(`${root}/`, `${link}/`));
    if (short.join().length <= MAX_MOUNT_DATA) return { ...mount, options: short };
    const detail = "The image has too many layers to mount.";
    return yield* EngineError.make({ operation, detail });
  });

  return { prepare, mounts: snapshots.mounts, remove, view, removeView: snapshots.remove };
};
