import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { HostShape } from "./HostResults.ts";
import * as LiveHost from "./LiveHost.ts";

type Shape = HostShape;

export class Host extends Context.Service<Host, Shape>()("alloco/host/Host") {}

export const fence = (host: HostShape): HostShape => {
  const fenced = <Args extends ReadonlyArray<unknown>, A, E, R>(
    name: string,
    fn: (...args: Args) => Effect.Effect<A, E, R>,
  ) => TxScope.fenced(`Host.${name}`, fn);
  return {
    acquireStoreLock: fenced("acquireStoreLock", host.acquireStoreLock),
    probeNode: fenced("probeNode", host.probeNode),
    storageOf: fenced("storageOf", host.storageOf),
    inMemory: fenced("inMemory", host.inMemory),
    canClone: fenced("canClone", host.canClone),
    probeIpv6: Effect.andThen(TxScope.assertOutsideWriteTx("Host.probeIpv6"), host.probeIpv6),
    portsInUse: Effect.andThen(TxScope.assertOutsideWriteTx("Host.portsInUse"), host.portsInUse),
    ensureVolumeDir: fenced("ensureVolumeDir", host.ensureVolumeDir),
    openPipe: fenced("openPipe", host.openPipe),
    setVolumeQuota: fenced("setVolumeQuota", host.setVolumeQuota),
    getVolumeQuotaUsage: fenced("getVolumeQuotaUsage", host.getVolumeQuotaUsage),
    getVolumeProject: fenced("getVolumeProject", host.getVolumeProject),
    walkDiskUsage: fenced("walkDiskUsage", host.walkDiskUsage),
    walkTree: fenced("walkTree", host.walkTree),
    invalidateDiskUsageCache: host.invalidateDiskUsageCache,
    ensureNestedDir: fenced("ensureNestedDir", host.ensureNestedDir),
    writeFileAt: fenced("writeFileAt", host.writeFileAt),
    createFileAt: fenced("createFileAt", host.createFileAt),
    writeStreamToFile: (root, relPath, content, options) =>
      Effect.andThen(
        TxScope.assertOutsideWriteTx("Host.writeStreamToFile"),
        host.writeStreamToFile(root, relPath, content, options),
      ),
    verifyNoSymlinkPath: fenced("verifyNoSymlinkPath", host.verifyNoSymlinkPath),
    statPath: fenced("statPath", host.statPath),
    statRoot: fenced("statRoot", host.statRoot),
    listDir: fenced("listDir", host.listDir),
    openDownload: fenced("openDownload", host.openDownload),
    readFile: fenced("readFile", host.readFile),
    streamFile: (root, relPath, options) =>
      Stream.unwrap(
        Effect.as(
          TxScope.assertOutsideWriteTx("Host.streamFile"),
          host.streamFile(root, relPath, options),
        ),
      ),
    renameFileAt: fenced("renameFileAt", host.renameFileAt),
    stampAt: fenced("stampAt", host.stampAt),
    removePath: fenced("removePath", host.removePath),
    removeTree: fenced("removeTree", host.removeTree),
    removeTreeAt: fenced("removeTreeAt", host.removeTreeAt),
    readCgroupMetrics: fenced("readCgroupMetrics", host.readCgroupMetrics),
  };
};

const make = (options?: LiveHost.Options) => Effect.map(LiveHost.make(options), fence);

export const layer = (options?: LiveHost.Options) =>
  Layer.effect(Host, make(options)).pipe(
    Layer.provide(BunFileSystem.layer),
    Layer.provide(BunPath.layer),
  );
