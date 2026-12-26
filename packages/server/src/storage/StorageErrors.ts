import { Bytes, type TemplateSyntax } from "@alloco/contract";
import { MAX_WALK_DEPTH, MAX_WALK_ENTRIES } from "@alloco/runtime/host/DirectoryWalks.ts";
import * as Schema from "effect/Schema";

/** Re-exported host faults so `api/` can map storage errors without importing `host/`. */
export type { HostFsError, QuotaError, SymlinkRefused } from "@alloco/runtime/host/HostErrors.ts";

export class VolumeBudgetExceeded extends Schema.TaggedError<VolumeBudgetExceeded>()(
  "VolumeBudgetExceeded",
  {
    requestedBytes: Schema.Int,
    availableBytes: Schema.Int,
    budgetBytes: Schema.Int,
  },
) {
  override get message() {
    return `disk: ${this.requestedBytes} bytes requested, ${this.availableBytes} of ${this.budgetBytes} available`;
  }
}

export class VolumeHasBackups extends Schema.TaggedError<VolumeHasBackups>()("VolumeHasBackups", {
  backups: Schema.Int,
}) {
  override get message() {
    return `The volume has ${this.backups} backup${this.backups === 1 ? "" : "s"}. Delete ${this.backups === 1 ? "the backup" : "the backups"} first, or set deleteBackups to delete both together.`;
  }
}

export class VolumeOwnershipConflict extends Schema.TaggedError<VolumeOwnershipConflict>()(
  "VolumeOwnershipConflict",
  {
    volumeId: Schema.String,
    owner: Schema.String,
    requested: Schema.String,
  },
) {
  override get message() {
    return `The volume belongs to ${this.owner}. The server runs as ${this.requested}. Use ${this.owner} or declare the same share group in both recipes.`;
  }
}

export class NestedMountInvalid extends Schema.TaggedError<NestedMountInvalid>()(
  "NestedMountInvalid",
  { target: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `${this.target}: ${this.reason}`;
  }
}

export class SeedFailed extends Schema.TaggedError<SeedFailed>()("SeedFailed", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `seeding ${this.path}: ${this.reason}`;
  }
}

export class SeedCapExceeded extends Schema.TaggedError<SeedCapExceeded>()("SeedCapExceeded", {
  resource: Schema.Literals(["bytes", "entries"]),
  cap: Schema.Int,
}) {
  override get message() {
    return this.resource === "bytes"
      ? "The image's files exceed the volume cap"
      : "The image's files exceed the volume's file count cap";
  }
}

export type TemplateError = TemplateSyntax.TemplateError;

export class KeyPatchError extends Schema.TaggedError<KeyPatchError>()("KeyPatchError", {
  target: Schema.String,
  key: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.target} ${this.key}: ${this.detail}`;
  }
}

export class FilesPathRefused extends Schema.TaggedError<FilesPathRefused>()("FilesPathRefused", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.path}: ${this.reason}`;
  }
}

export class FilesExist extends Schema.TaggedError<FilesExist>()("FilesExist", {
  path: Schema.String,
  entries: Schema.Int,
}) {
  override get message() {
    return this.entries === 1
      ? `1 entry already exists in ${this.path}.`
      : `${this.entries} entries already exist in ${this.path}.`;
  }
}

export class FilesNotFound extends Schema.TaggedError<FilesNotFound>()("FilesNotFound", {
  path: Schema.String,
}) {
  override get message() {
    return `${this.path} does not exist`;
  }
}

const Unmeasured = Schema.Struct({
  reason: Schema.Literals(["depth", "entries", "time"]),
  path: Schema.String,
});
export type Unmeasured = typeof Unmeasured.Type;

const unmeasuredMessage = (unmeasured: Unmeasured) => {
  switch (unmeasured.reason) {
    case "depth": {
      const parts = unmeasured.path.split("/");
      const shown = parts.length > 3 ? `${parts.slice(0, 3).join("/")}/…` : unmeasured.path;
      return `Can't measure this volume: ${shown} exceeds ${MAX_WALK_DEPTH} levels of folders. Move its contents to a shallower folder or remove them.`;
    }
    case "entries":
      return `Can't measure this volume: it contains more than ${MAX_WALK_ENTRIES.toLocaleString("en")} files and folders. Remove some and try again.`;
    case "time":
      return "Can't measure this volume: counting its files took over a minute. Remove some files and try again.";
  }
};

export class VolumeUnmeasurable extends Schema.TaggedError<VolumeUnmeasurable>()(
  "VolumeUnmeasurable",
  { volumeId: Schema.String, unmeasured: Unmeasured },
) {
  override get message() {
    return unmeasuredMessage(this.unmeasured);
  }
}

export const OverLimit = {
  resource: Schema.optionalKey(Schema.Literals(["disk", "inodes"])),
  bytesUsed: Schema.Int,
  incomingBytes: Schema.Int,
  capBytes: Schema.Int,
  inodesUsed: Schema.optionalKey(Schema.Int),
  incomingInodes: Schema.optionalKey(Schema.Int),
  inodesCap: Schema.optionalKey(Schema.Int),
  unmeasured: Schema.optionalKey(Unmeasured),
};

export class FilesOverDiskLimit extends Schema.TaggedError<FilesOverDiskLimit>()(
  "FilesOverDiskLimit",
  {
    volumeId: Schema.String,
    volumeName: Schema.optionalKey(Schema.String),
    ...OverLimit,
  },
) {
  override get message() {
    if (this.unmeasured !== undefined) return unmeasuredMessage(this.unmeasured);
    const volume = this.volumeName ?? "The volume";
    if (
      this.resource === "inodes" &&
      this.inodesUsed !== undefined &&
      this.incomingInodes !== undefined &&
      this.inodesCap !== undefined
    ) {
      return `${volume} has no room for ${this.incomingInodes} more files: it has ${this.inodesUsed} of ${this.inodesCap}. Remove files or raise its limit.`;
    }
    return `${volume} has no room for ${Bytes.format(this.incomingBytes)} more: it uses ${Bytes.format(this.bytesUsed)} of ${Bytes.format(this.capBytes)}. Remove files or raise its limit.`;
  }
}

export class FilesHelperFailed extends Schema.TaggedError<FilesHelperFailed>()(
  "FilesHelperFailed",
  { exitCode: Schema.Int, detail: Schema.String },
) {
  override get message() {
    return `file helper exited with ${this.exitCode}: ${this.detail}`;
  }
}

/** A compression that stopped because a person asked it to. */
export class CompressionStopped extends Schema.TaggedError<CompressionStopped>()(
  "CompressionStopped",
  {},
) {
  override get message() {
    return "Stopped. Nothing was created.";
  }
}

/** A compression whose worker ended without saying how: its archive may be there or not. */
export class CompressionUnconfirmed extends Schema.TaggedError<CompressionUnconfirmed>()(
  "CompressionUnconfirmed",
  { archive: Schema.String, output: Schema.String },
) {
  override get message() {
    return `Could not confirm whether ${this.archive} was created. Check the folder before trying again. ${this.output}`;
  }
}

/** Asked to stop, an operation that is no compression, or is not at it now. */
export class NotCompressing extends Schema.TaggedError<NotCompressing>()("NotCompressing", {
  state: Schema.String,
}) {
  override get message() {
    return this.state === "running"
      ? "This operation cannot be stopped now."
      : `This operation is ${this.state}. There is nothing left to stop.`;
  }
}

export class UploadRejected extends Schema.TaggedError<UploadRejected>()("UploadRejected", {
  uploadId: Schema.String,
  offset: Schema.Int,
  reason: Schema.String,
}) {
  override get message() {
    return `upload ${this.uploadId} at ${this.offset}: ${this.reason}`;
  }
}
