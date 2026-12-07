import * as Arr from "effect/Array";

import { canonicalJson } from "./CanonicalJson.ts";
// moby/profiles seccomp v0.3.0 `default.json` (Apache-2.0), verbatim: Docker 29's own default.
import dockerDefault from "./DockerDefaultSeccomp.json" with { type: "json" };

interface SeccompArg {
  readonly index: number;
  readonly value: number;
  readonly valueTwo?: number;
  readonly op: string;
}

interface SeccompFilter {
  readonly caps?: ReadonlyArray<string>;
  readonly arches?: ReadonlyArray<string>;
  readonly minKernel?: string;
}

export interface SeccompRule {
  readonly names: ReadonlyArray<string>;
  readonly action: string;
  readonly args?: ReadonlyArray<SeccompArg> | null;
  readonly includes?: SeccompFilter;
  readonly excludes?: SeccompFilter;
  readonly errnoRet?: number;
  readonly comment?: string;
}

export interface SeccompProfile {
  readonly defaultAction: string;
  readonly defaultErrnoRet?: number;
  readonly archMap: ReadonlyArray<{
    readonly architecture: string;
    readonly subArchitectures: ReadonlyArray<string> | null;
  }>;
  readonly syscalls: ReadonlyArray<SeccompRule>;
}

const base: SeccompProfile = dockerDefault;

/** Quota-mutating ioctls blocked in containers: `FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, and 32-bit compat `FS_IOC32_SETFLAGS`. */
export const BLOCKED_IOCTLS = [0x40_1c_58_20, 0x40_08_66_02, 0x40_04_66_02] as const;

const STRIPPED_SYSCALLS = new Set(["quotactl", "quotactl_fd"]);

const EPERM = 1;
const WORD_BITS = 32;

const isBlockedPrefix = (prefix: number, depth: number) =>
  Arr.some(BLOCKED_IOCTLS, (request) => Math.floor(request / 2 ** (WORD_BITS - depth)) === prefix);

// Minimal 32-bit prefixes covering all ioctl numbers except `BLOCKED_IOCTLS`; masking the low 32 bits also blocks high-word aliases.
const allowedPrefixes = (): ReadonlyArray<{ readonly prefix: number; readonly depth: number }> => {
  const found: Array<{ readonly prefix: number; readonly depth: number }> = [];
  const cover = (prefix: number, depth: number) => {
    if (depth > 0 && !isBlockedPrefix(prefix, depth)) {
      found.push({ prefix, depth });
      return;
    }
    if (depth === WORD_BITS) return;
    cover(prefix * 2, depth + 1);
    cover(prefix * 2 + 1, depth + 1);
  };
  cover(0, 0);
  return found;
};

const maskedIoctl = (action: string, mask: number, value: number): SeccompRule => ({
  names: ["ioctl"],
  action,
  args: [{ index: 1, value: mask, valueTwo: value, op: "SCMP_CMP_MASKED_EQ" }],
});

// One rule per allowed prefix keeps a single comparison per rule so runc does not split it.
export const allowedIoctlRules: ReadonlyArray<SeccompRule> = Arr.map(
  allowedPrefixes(),
  ({ prefix, depth }) => {
    const span = 2 ** (WORD_BITS - depth);
    return maskedIoctl("SCMP_ACT_ALLOW", 2 ** WORD_BITS - span, prefix * span);
  },
);

const blockedIoctlRules: ReadonlyArray<SeccompRule> = Arr.map(BLOCKED_IOCTLS, (request) => ({
  ...maskedIoctl("SCMP_ACT_ERRNO", 0xff_ff_ff_ff, request),
  errnoRet: EPERM,
}));

const isUnconditionalAllow = (rule: SeccompRule) =>
  rule.action === "SCMP_ACT_ALLOW" && (rule.args === undefined || rule.args === null);

const tightened = (rule: SeccompRule): SeccompRule => ({
  ...rule,
  names: Arr.filter(
    rule.names,
    (name) => !STRIPPED_SYSCALLS.has(name) && !(name === "ioctl" && isUnconditionalAllow(rule)),
  ),
});

/**
 * Docker default seccomp profile with `quotactl`/`quotactl_fd` stripped and unconditional `ioctl`
 * replaced by prefix allow-rules plus explicit `EPERM` for `BLOCKED_IOCTLS` (`io_uring_*` and
 * `file_setattr` remain absent/denied).
 */
export const prefixEperm: SeccompProfile = {
  ...base,
  syscalls: [
    ...Arr.filter(Arr.map(base.syscalls, tightened), (rule) => rule.names.length > 0),
    ...allowedIoctlRules,
    ...blockedIoctlRules,
  ],
};

export const prefixEpermJson: string = canonicalJson(prefixEperm);
