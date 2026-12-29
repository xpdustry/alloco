import * as NodeUtil from "node:util";

import type { Footprint, RefusalKind } from "./WorkerProtocol.ts";

/** The job cannot be done as asked. `kind` says which refusals a client can act on. */
export class Refused extends Error {
  readonly detail: string;
  readonly kind: RefusalKind;
  constructor(detail: string, kind: RefusalKind = {}) {
    super(detail);
    this.detail = detail;
    this.kind = kind;
  }
}

export const refused = (name: string, reason: string) =>
  new Refused(name === "" ? reason : `${name}: ${reason}`);

export const alreadyThere = (detail: string, entries = 1) =>
  new Refused(detail, { exists: true, entries });

export class DiskFull extends Error {
  readonly footprint: Footprint | undefined;
  constructor(detail: string, footprint?: Footprint) {
    super(detail);
    this.footprint = footprint;
  }
}

/** Why a restore stopped, and whether it had changed the volume by then. */
export class Stopped extends Error {
  readonly reason: unknown;
  readonly mutated: boolean;
  constructor(reason: unknown, mutated: boolean) {
    super(reasonOf(reason));
    this.reason = reason;
    this.mutated = mutated;
  }
}

/** A person asked the job to stop, and it did: whoever throws this left nothing behind. */
export class StoppedOnRequest extends Error {}

export const errnoCode = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

export const isNoSpace = (error: unknown) => ["ENOSPC", "EDQUOT"].includes(errnoCode(error) ?? "");

export const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(errnoCode(error) ?? "");

/** A system error in words: its own message names a path under `/proc/self/fd`. */
export const reasonOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  return "errno" in error && typeof error.errno === "number"
    ? NodeUtil.getSystemErrorMessage(error.errno)
    : error.message;
};

/** A system error on the entry `name`, saying so. Any other error as it is. */
export const named = (name: string, error: unknown): unknown => {
  const code = errnoCode(error);
  if (code === undefined) return error;
  const detail = `${name === "" ? "." : name}: ${reasonOf(error)}`;
  if (isNoSpace(error)) return new DiskFull(detail);
  if (code === "EACCES" || code === "EPERM") return new Refused(detail);
  return Object.assign(new Error(detail), { code });
};

export const onEntry = <A>(name: string, call: () => A): A => {
  try {
    return call();
  } catch (error) {
    throw named(name, error);
  }
};
