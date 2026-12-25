import * as Arr from "effect/Array";

import type { SeccompProfile, SeccompRule } from "../Seccomp.ts";

/** Go's architecture names, as image platforms and the Docker profile's filters use them. */
const NATIVE: Readonly<Record<string, string>> = {
  amd64: "SCMP_ARCH_X86_64",
  arm64: "SCMP_ARCH_AARCH64",
};

export interface OciSeccomp {
  readonly defaultAction: string;
  readonly defaultErrnoRet?: number;
  readonly architectures: ReadonlyArray<string>;
  readonly syscalls: ReadonlyArray<
    Pick<SeccompRule, "names" | "action" | "errnoRet"> & {
      readonly args?: NonNullable<SeccompRule["args"]>;
    }
  >;
}

/**
 * Resolves Docker's profile format, whose rules depend on the node and on the container's
 * capabilities, to the plain one runc reads (moby/profiles `seccomp_linux.go`, `setupSeccomp`).
 * `minKernel` always holds: idmapped mounts already need a newer kernel than any rule names.
 */
export const resolve = (
  profile: SeccompProfile,
  node: { readonly architecture: string; readonly capabilities: ReadonlyArray<string> },
): OciSeccomp => {
  const native = NATIVE[node.architecture];
  const applies = ({ includes, excludes }: SeccompRule) =>
    excludes?.minKernel === undefined &&
    !(excludes?.arches ?? []).includes(node.architecture) &&
    !Arr.some(excludes?.caps ?? [], (cap) => node.capabilities.includes(cap)) &&
    (includes?.arches === undefined ||
      includes.arches.length === 0 ||
      includes.arches.includes(node.architecture)) &&
    Arr.every(includes?.caps ?? [], (cap) => node.capabilities.includes(cap));
  return {
    defaultAction: profile.defaultAction,
    ...(profile.defaultErrnoRet === undefined ? {} : { defaultErrnoRet: profile.defaultErrnoRet }),
    architectures: Arr.flatMap(
      Arr.filter(profile.archMap, ({ architecture }) => architecture === native),
      ({ architecture, subArchitectures }) => [architecture, ...(subArchitectures ?? [])],
    ),
    syscalls: Arr.map(
      Arr.filter(profile.syscalls, applies),
      ({ names, action, args, errnoRet }) => ({
        names,
        action,
        ...(errnoRet === undefined ? {} : { errnoRet }),
        ...(args === undefined || args === null || args.length === 0 ? {} : { args }),
      }),
    ),
  };
};
