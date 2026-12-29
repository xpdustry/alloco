import type { FileMode } from "@alloco/contract";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { HostFsError } from "./HostErrors.ts";
import type { HostGid, HostUid } from "./Ownership.ts";
import type { Ownership } from "./PinnedPath.ts";

export type Lsm = "apparmor" | "selinux" | "none";

export interface Ipv6Probe {
  /** Global unicast addresses, without the unique local ones (`fc00::/7`). */
  readonly addresses: ReadonlyArray<string>;
  readonly defaultRoute: boolean;
}

export const hasPublicIpv6 = (probe: Ipv6Probe) => probe.addresses.length > 0 && probe.defaultRoute;

export interface Route {
  readonly device: string;
  /** `address/prefix`. */
  readonly destination: string;
}

export interface NodeProbe {
  readonly kernelVersion: string;
  readonly cgroup: {
    readonly version: "2" | "1" | "none";
    readonly cpu: boolean;
    readonly memory: boolean;
    readonly pids: boolean;
    readonly io: boolean;
  };
  readonly lsm: { readonly kind: Lsm; readonly detail: string };
  readonly projectQuota: {
    readonly supported: boolean;
    readonly fsType: string;
    readonly detail: string;
  };
  readonly portsFree: { readonly http: boolean; readonly https: boolean };
  readonly ipv6: Ipv6Probe;
  readonly storageHeadroom: Storage;
  /** The host's IPv4 routes, project bridges' included. */
  readonly routes: ReadonlyArray<Route>;
}

export interface IoStat {
  readonly readBytes: number;
  readonly writeBytes: number;
}

/** `null` is a file that is missing or cannot be read, `"max"` a limit that is not set. */
export interface CgroupMetrics {
  readonly cpu: { readonly usageUsec: number } | null;
  readonly memory: {
    readonly current: number | null;
    readonly max: number | "max" | null;
    readonly swapMax: number | "max" | null;
    readonly events: { readonly oomKill: number } | null;
  };
  readonly io: IoStat | null;
  readonly pids: { readonly current: number | null; readonly max: number | "max" | null };
}

export interface PathInfo {
  readonly type: "directory" | "file" | "other";
  readonly size: number;
  readonly uid: HostUid;
  readonly gid: HostGid;
  readonly mode: FileMode.FileMode;
}

/** `length` bytes from `offset`, as an HTTP `Range` asks for. */
export interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

export interface FileRead {
  readonly content: Uint8Array;
  readonly info: PathInfo;
}

/** `kept` is a directory that is not empty. */
export type Removal = "removed" | "kept" | "missing";

export interface DirEntry {
  readonly name: string;
  readonly type: "file" | "directory" | "symlink" | "other";
  readonly size: number;
  /** Epoch seconds. */
  readonly modifiedAt: number;
  readonly mode: FileMode.FileMode;
}

export type DirListing =
  | {
      readonly _tag: "listed";
      readonly entries: ReadonlyArray<DirEntry>;
      readonly truncated: boolean;
    }
  | { readonly _tag: "missing" }
  | { readonly _tag: "notDirectory" };

export interface FileWrite extends Ownership {
  readonly mode: FileMode.FileMode;
}

export type Owner = Required<Ownership>;

export interface Storage {
  /** Filesystem identifier (`st_dev`). */
  readonly device: string;
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly blockBytes: number;
  readonly availableFiles: number;
  readonly totalFiles: number;
}

export interface Pipe {
  /** What is written into the pipe, until `end` and the last other writer closing it. */
  readonly bytes: Stream.Stream<Uint8Array, HostFsError>;
  /** Lets `bytes` end: until then the pipe waits for a writer that has not opened it yet. */
  readonly end: Effect.Effect<void>;
}
