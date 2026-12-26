import { Ids, OperationSteps } from "@alloco/contract";
import * as Schema from "effect/Schema";

import * as StepDefinitions from "#ops/StepDefinitions.ts";

import { BackupKind } from "./BackupRecords.ts";
import { StoredDestination } from "./BackupTargets.ts";

export const STEPS = OperationSteps.BACKUP;

export const CopyInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  kind: BackupKind,
  workerImage: Schema.String,
  /**
   * A restore's safety copy stops readers too, and leaves every mounter stopped for `replace`.
   * `false` for a recipe run's safety copy, which quiesces only the writers it locked. Absent: a
   * restore's, for kind `safety`.
   */
  stopsReaders: Schema.optionalKey(Schema.Boolean),
});

export const StoreInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  kind: BackupKind,
  policyId: Schema.NullOr(Ids.BackupPolicyId),
  destination: StoredDestination,
});

const VolumeInput = Schema.Struct({ volumeId: Ids.VolumeId });

export const ReplaceInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  workerImage: Schema.String,
});

const StartInput = Schema.Struct({ volumeId: Ids.VolumeId, keepStopped: Schema.Boolean });

/**
 * The volume as `copy` found it: everything `store` needs. A standalone backup releases the
 * volume after copying, so the volume may be deleted before the archive is uploaded.
 */
const CopySource = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  projectId: Ids.ProjectId,
  organisationId: Ids.OrgId,
  /** Whether the copy includes the volume's managed files; the backup record keeps this. */
  managedFiles: Schema.Boolean,
  /** Whether a server that saves for backups ran and did not confirm that it had. */
  unsaved: Schema.optionalKey(Schema.Boolean),
  /** The backup's place among copies, and when its copy was taken: the record keeps both. */
  seq: Schema.Int,
  capturedAt: Schema.Int,
  /**
   * A snapshot `store` archives first: the tar size `copy` measured, the most disk the snapshot
   * can hold, and its worker.
   */
  snapshot: Schema.optionalKey(
    Schema.Struct({ tarBytes: Schema.Int, heldBytes: Schema.Int, workerImage: Schema.String }),
  ),
});

export type CopySource = typeof CopySource.Type;

/** The writers this operation found with a process and that did not confirm a save in it. */
const Unsaved = Schema.Array(Ids.UnitId);

/** What `copy` decided before its worker was made: a resumed copy keeps all of it. */
const Measured = Schema.Struct({
  tarBytes: Schema.Int,
  /** The most disk a snapshot can hold, `null` when the copy archives directly. */
  heldBytes: Schema.NullOr(Schema.Int),
  /** Whether running servers are paused for the copy, which bounds how long it may take. */
  pauses: Schema.Boolean,
  unsaved: Unsaved,
  exclude: Schema.Array(Schema.String),
  /** Root entries left out: the scratch of a recipe that installs into the volume. */
  leaveOut: Schema.Array(Schema.String),
  managedFiles: Schema.Boolean,
});

export type Measured = typeof Measured.Type;

export const CopyState = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("saving"), unsaved: Unsaved }),
  Schema.Struct({ phase: Schema.Literal("measured"), measured: Measured }),
  Schema.Struct({ phase: Schema.Literal("copied"), source: CopySource }),
]);

/** A packed snapshot is gone from scratch: a resumed or retried `store` only uploads. */
export const StoreState = Schema.Struct({ phase: Schema.Literal("packed") });

/** Every mounter that wants to run, as `stop` found it: `stopped` had no live container. */
const StopState = Schema.Struct({
  mounters: Schema.Array(
    Schema.Struct({ unit: Ids.UnitId, state: Schema.Literals(["running", "paused", "stopped"]) }),
  ),
});

export type Mounter = (typeof StopState.Type)["mounters"][number];

const ReplaceState = Schema.Union([
  Schema.Struct({ phase: Schema.Literals(["fetched", "replaced"]) }),
  Schema.Struct({ phase: Schema.Literal("writing"), attempt: Schema.Int }),
]);

export type ReplacePhase = (typeof ReplaceState.Type)["phase"];

const CheckState = Schema.Struct({ phase: Schema.Literal("checked") });

export const specs = {
  copy: StepDefinitions.spec(STEPS.copy, CopyInput, CopyState),
  store: StepDefinitions.spec(STEPS.store, StoreInput, StoreState),
  stop: StepDefinitions.spec(STEPS.stop, VolumeInput, StopState),
  start: StepDefinitions.spec(STEPS.start, StartInput, Schema.Never),
  check: StepDefinitions.spec(STEPS.check, ReplaceInput, CheckState),
  replace: StepDefinitions.spec(STEPS.replace, ReplaceInput, ReplaceState),
};
