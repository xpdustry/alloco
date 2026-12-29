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

export class FilesOverDiskLimit extends Schema.TaggedError<FilesOverDiskLimit>()(
  "FilesOverDiskLimit",
  {
    volumeId: Schema.String,
    volumeName: Schema.String,
    /** What the volume has too little of. */
    resource: Schema.Literals(["disk", "inodes"]),
    used: Schema.Int,
    incoming: Schema.Int,
    cap: Schema.Int,
    /** What unfinished uploads will still take. */
    held: Schema.Int,
    unmeasured: Schema.optionalKey(Unmeasured),
  },
) {
  override get message() {
    if (this.unmeasured !== undefined) return unmeasuredMessage(this.unmeasured);
    const [incoming, used, held] =
      this.resource === "inodes"
        ? [`${this.incoming} more files`, `has ${this.used} of ${this.cap}`, `${this.held}`]
        : [
            `${Bytes.format(this.incoming)} more`,
            `uses ${Bytes.format(this.used)} of ${Bytes.format(this.cap)}`,
            Bytes.format(this.held),
          ];
    return this.held > 0
      ? `${this.volumeName} has no room for ${incoming}: it ${used}, and unfinished uploads hold ${held}. Wait for them, cancel them or raise its limit.`
      : `${this.volumeName} has no room for ${incoming}: it ${used}. Remove files or raise its limit.`;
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
