import * as Arr from "effect/Array";
import * as Record from "effect/Record";

import * as Policy from "./ContainerPolicy.ts";
import type { ContainerCreateSpec, NetworkAttachment } from "./EngineTypes.ts";
import { type Kind } from "./Labels.ts";

export { type Lsm, type NodeContext, specHash } from "./ContainerPolicy.ts";

const tmpfsOptions = (tmpfs: Policy.Tmpfs) =>
  `rw,${tmpfs.exec ? "exec" : "noexec"},nosuid,nodev,size=${tmpfs.bytes},mode=${tmpfs.mode.toString(8)}`;

/** Mount options by path, as `inspectContainer` reports them. */
export const tmpfsBodyOf = (tmpfs: ReadonlyArray<Policy.Tmpfs>): Readonly<Record<string, string>> =>
  Record.fromEntries(Arr.map(tmpfs, (entry) => [entry.path, tmpfsOptions(entry)] as const));

export const declaresVolume = (declared: ReadonlyArray<string>, path: string): boolean =>
  Arr.some(
    declared,
    (volume) => Policy.withoutTrailingSlash(volume) === Policy.withoutTrailingSlash(path),
  );

export const hostNetworkRefusal = (spec: {
  readonly kind: Kind;
  readonly network: NetworkAttachment;
}): string | undefined =>
  spec.network.mode === "host" && spec.kind !== "gateway"
    ? `container kind "${spec.kind}" may not attach to the host network: only the gateway may`
    : undefined;

export const nestingRefusal = (spec: {
  readonly kind: Kind;
  readonly userNamespaces?: boolean | undefined;
}): string | undefined =>
  spec.userNamespaces === true && spec.kind !== "builder"
    ? `container kind "${spec.kind}" may not nest user namespaces: only a builder may`
    : undefined;

export const createRefusal = (spec: ContainerCreateSpec): string | undefined =>
  hostNetworkRefusal(spec) ?? nestingRefusal(spec);
