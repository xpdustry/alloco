// moby/profiles seccomp v0.3.0 `default.json` (Apache-2.0), verbatim.
import mobyDefault from "./MobyDefaultSeccomp.json" with { type: "json" };

interface Rule {
  readonly names: ReadonlyArray<string>;
  readonly action: string;
  readonly args?: ReadonlyArray<{
    readonly index: number;
    readonly value: number;
    readonly valueTwo?: number;
    readonly op: string;
  }> | null;
  readonly errnoRet?: number;
}

interface Filter {
  readonly caps?: ReadonlyArray<string>;
  readonly arches?: ReadonlyArray<string>;
  readonly minKernel?: string;
}

const base: {
  readonly defaultAction: string;
  readonly defaultErrnoRet?: number;
  readonly archMap: ReadonlyArray<{
    readonly architecture: string;
    readonly subArchitectures: ReadonlyArray<string> | null;
  }>;
  readonly syscalls: ReadonlyArray<
    Rule & { readonly includes?: Filter; readonly excludes?: Filter }
  >;
} = mobyDefault;

/** Go's architecture names, as image platforms and the profile's filters use them. */
const NATIVE: Readonly<Record<string, string>> = {
  amd64: "SCMP_ARCH_X86_64",
  arm64: "SCMP_ARCH_AARCH64",
};

/** These change quotas: `FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, and 32-bit compat `FS_IOC32_SETFLAGS`. */
const BLOCKED_IOCTLS = [0x40_1c_58_20, 0x40_08_66_02, 0x40_04_66_02] as const;
const STRIPPED_SYSCALLS = new Set(["quotactl", "quotactl_fd"]);

const ioctl = (action: string, mask: number, valueTwo: number): Rule => ({
  names: ["ioctl"],
  action,
  args: [{ index: 1, value: mask, valueTwo, op: "SCMP_CMP_MASKED_EQ" }],
});

/**
 * The fewest prefixes of 32 bits that cover every ioctl but the blocked ones. One rule for each
 * keeps a single comparison per rule, so runc does not split it, and a mask of the low 32 bits also
 * blocks aliases with high bits.
 */
const allowedIoctls = (prefix = 0, depth = 0): ReadonlyArray<Rule> => {
  const span = 2 ** (32 - depth);
  const hasBlocked = BLOCKED_IOCTLS.some((request) => Math.floor(request / span) === prefix);
  if (!hasBlocked) return [ioctl("SCMP_ACT_ALLOW", 2 ** 32 - span, prefix * span)];
  return depth === 32
    ? []
    : [...allowedIoctls(prefix * 2, depth + 1), ...allowedIoctls(prefix * 2 + 1, depth + 1)];
};

const EPERM = 1;
const IOCTLS: ReadonlyArray<Rule> = [
  ...allowedIoctls(),
  ...BLOCKED_IOCTLS.map((request) => ({
    ...ioctl("SCMP_ACT_ERRNO", 0xff_ff_ff_ff, request),
    errnoRet: EPERM,
  })),
];

/**
 * Docker's default profile without the calls that change quotas, as runc reads it: its rules that
 * depend on the node and on capabilities are resolved (moby/profiles `seccomp_linux.go`).
 * `minKernel` always holds: idmapped mounts already need a newer kernel than any rule names.
 */
export const profileFor = (architecture: string, capabilities: ReadonlyArray<string>) => {
  const holds = (cap: string) => capabilities.includes(cap);
  const applies = ({ includes, excludes }: (typeof base.syscalls)[number]) =>
    excludes?.minKernel === undefined &&
    excludes?.arches?.includes(architecture) !== true &&
    excludes?.caps?.some(holds) !== true &&
    (includes?.arches ?? [architecture]).includes(architecture) &&
    (includes?.caps ?? []).every(holds);
  const { defaultAction, defaultErrnoRet, archMap, syscalls } = base;
  const kept = syscalls.filter(applies).flatMap(({ names, action, args, errnoRet }) => {
    const hasArgs = args !== undefined && args !== null && args.length > 0;
    const allowed = names.filter(
      (name) => !STRIPPED_SYSCALLS.has(name) && (name !== "ioctl" || hasArgs),
    );
    if (allowed.length === 0) return [];
    return [
      {
        names: allowed,
        action,
        ...(errnoRet === undefined ? {} : { errnoRet }),
        ...(hasArgs ? { args } : {}),
      },
    ];
  });
  return {
    defaultAction,
    ...(defaultErrnoRet === undefined ? {} : { defaultErrnoRet }),
    architectures: archMap
      .filter((each) => each.architecture === NATIVE[architecture])
      .flatMap((each) => [each.architecture, ...(each.subArchitectures ?? [])]),
    syscalls: [...kept, ...IOCTLS],
  };
};
