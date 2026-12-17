import * as NodeUtil from "node:util";

export interface Footprint {
  readonly entries: number;
  readonly bytes: number;
  readonly inodes: number;
  /** Unrounded sum of regular file sizes. */
  readonly contents: number;
}

export const NO_FOOTPRINT: Footprint = { entries: 0, bytes: 0, inodes: 0, contents: 0 };

const isEmpty = (footprint: Footprint) =>
  footprint.entries === 0 &&
  footprint.bytes === 0 &&
  footprint.inodes === 0 &&
  footprint.contents === 0;

export class Refused extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(detail);
    this.detail = detail;
  }
}

export class Missing extends Refused {}

export class Exists extends Refused {
  readonly entries: number | undefined;
  constructor(detail: string, entries?: number) {
    super(detail);
    this.entries = entries;
  }
}

export const refused = (name: string, reason: string) =>
  new Refused(name === "" ? reason : `${name}: ${reason}`);

export class DiskFull extends Error {
  readonly detail: string;
  footprint: Footprint;
  constructor(detail: string, footprint: Footprint = NO_FOOTPRINT) {
    super(detail);
    this.detail = detail;
    this.footprint = footprint;
  }
}

export const withFootprint = (error: unknown, footprint: Footprint): unknown => {
  if (error instanceof DiskFull && isEmpty(error.footprint)) error.footprint = footprint;
  return error;
};

export const hasFootprint = (error: DiskFull) => !isEmpty(error.footprint);

/** Whether a job has changed the volume yet, for its failure to report. */
export interface Progress {
  mutated: boolean;
}

export class Stopped extends Error {
  readonly reason: unknown;
  readonly mutated: boolean;
  constructor(reason: unknown, mutated: boolean) {
    super(messageOf(reason));
    this.reason = reason;
    this.mutated = mutated;
  }
}

/** A person asked the job to stop, and it did: whoever throws this left nothing behind. */
export class StoppedOnRequest extends Error {
  constructor() {
    super("stopped on request");
  }
}

export const errnoCode = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

export const isNoSpace = (error: unknown) => {
  const code = errnoCode(error);
  return code === "ENOSPC" || code === "EDQUOT";
};

export const isMissing = (error: unknown) => {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// Strip `/proc/self/fd/...` paths from OS error messages using Node's errno description.
export const reasonOf = (error: unknown): string =>
  error instanceof Error && "errno" in error && typeof error.errno === "number"
    ? NodeUtil.getSystemErrorMessage(error.errno)
    : messageOf(error);

export const entryError = (name: string, error: unknown): unknown => {
  const code = errnoCode(error);
  if (code === undefined) return error;
  if (code === "EACCES" || code === "EPERM")
    return refused(name, "it cannot be read: permission denied");
  const syscall = error instanceof Error && "syscall" in error ? error.syscall : undefined;
  return Object.assign(new Error(`${name === "" ? "." : name}: ${reasonOf(error)}`), {
    code,
    syscall,
  });
};

export const diskFullOf = (name: string, error: unknown): unknown =>
  isNoSpace(error) ? new DiskFull(`${name}: ${reasonOf(error)}`) : error;
