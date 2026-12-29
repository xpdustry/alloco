import * as Schema from "effect/Schema";

import { codeOf } from "./Native.ts";

export class LockHeld extends Schema.TaggedError<LockHeld>()("LockHeld", { path: Schema.String }) {
  override get message() {
    return `${this.path} is locked by another alloco process; stop it before starting this one.`;
  }
}

export class QuotaUnavailable extends Schema.TaggedError<QuotaUnavailable>()("QuotaUnavailable", {
  path: Schema.String,
  reason: Schema.String,
}) {}

export class QuotaError extends Schema.TaggedError<QuotaError>()("QuotaError", {
  path: Schema.String,
  operation: Schema.String,
  errno: Schema.String,
}) {}

export class HostFsError extends Schema.TaggedError<HostFsError>()("HostFsError", {
  operation: Schema.String,
  path: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.operation} ${this.path} failed: ${this.detail}`;
  }
}

const isHostFsError = Schema.is(HostFsError);

export const fsError = (operation: string, target: string) => (cause: unknown) =>
  isHostFsError(cause)
    ? cause
    : HostFsError.make({
        operation,
        path: target,
        detail: codeOf(cause) ?? (cause instanceof Error ? cause.message : String(cause)),
      });

export class FileUnreadable extends Schema.TaggedError<FileUnreadable>()("FileUnreadable", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.path}: ${this.reason}`;
  }
}

export class SymlinkRefused extends Schema.TaggedError<SymlinkRefused>()("SymlinkRefused", {
  root: Schema.String,
  path: Schema.String,
}) {
  override get message() {
    return `${this.path} is a symlink: alloco refuses to follow it.`;
  }
}

export const isSymlinkRefused = Schema.is(SymlinkRefused);

export class FileExists extends Schema.TaggedError<FileExists>()("FileExists", {
  path: Schema.String,
}) {
  override get message() {
    return `${this.path} already exists.`;
  }
}

/** Container cgroup vanished (the systemd driver removes it on container exit). */
export class CgroupNotFound extends Schema.TaggedError<CgroupNotFound>()("CgroupNotFound", {
  path: Schema.String,
}) {}
