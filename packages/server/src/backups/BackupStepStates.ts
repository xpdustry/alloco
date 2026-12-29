import { Backups, Ids, OperationSteps } from "@alloco/contract";
import * as Schema from "effect/Schema";

import * as StepDefinitions from "#ops/StepDefinitions.ts";

export const STEPS = OperationSteps.BACKUP;

const CopyInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  kind: Backups.BackupKind,
  workerImage: Schema.String,
  /** `false` for the safety copy of a recipe run, which stopped the servers it locked itself. */
  stopsReaders: Schema.optionalKey(Schema.Boolean),
});
export type CopyInput = typeof CopyInput.Type;

const StoreInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  kind: Backups.BackupKind,
  policyId: Schema.NullOr(Ids.BackupPolicyId),
  destination: Backups.BackupDestination,
});
export type StoreInput = typeof StoreInput.Type;

/**
 * The volume as `copy` found it. A standalone backup lets go of the volume then, so it may be gone
 * before its archive is stored.
 */
const CopySource = Schema.Struct({
  id: Ids.VolumeId,
  name: Schema.String,
  projectId: Ids.ProjectId,
  organisationId: Ids.OrgId,
  managedFiles: Schema.Boolean,
  /** Whether a server that saves for backups did not confirm that it had. */
  unsaved: Schema.optionalKey(Schema.Boolean),
  seq: Schema.Int,
  capturedAt: Schema.Int,
  /** What `store` packs first: how large its tar gets, and the most disk it can hold. */
  snapshot: Schema.optionalKey(
    Schema.Struct({ tarBytes: Schema.Int, heldBytes: Schema.Int, workerImage: Schema.String }),
  ),
});
export type CopySource = typeof CopySource.Type;

/** Without a `source`, a copy that began: its servers were or will be asked to save. */
const CopyState = Schema.Struct({
  phase: Schema.String,
  source: Schema.optionalKey(CopySource),
});

const StoreState = Schema.Struct({ phase: Schema.Literals(["packed", "done"]) });

const VolumeInput = Schema.Struct({ volumeId: Ids.VolumeId });

const RestoreInput = Schema.Struct({
  volumeId: Ids.VolumeId,
  backupId: Ids.BackupId,
  workerImage: Schema.String,
});
export type RestoreInput = typeof RestoreInput.Type;

/** Every mounter that wants to run, as `stop` found it: `stopped` had no live container. */
const StopState = Schema.Struct({
  mounters: Schema.Array(
    Schema.Struct({ unit: Ids.UnitId, state: Schema.Literals(["running", "paused", "stopped"]) }),
  ),
});
export type Mounter = (typeof StopState.Type)["mounters"][number];

const StartInput = Schema.Struct({ volumeId: Ids.VolumeId, keepStopped: Schema.Boolean });

/**
 * `writing` is committed before the worker can start: from then on the volume may hold anything.
 * `attempt` is the one that first wrote.
 */
const ReplaceState = Schema.Struct({
  phase: Schema.Literals(["fetched", "writing", "replaced"]),
  attempt: Schema.optionalKey(Schema.Int),
});
export type ReplaceState = typeof ReplaceState.Type;

export const specs = {
  copy: StepDefinitions.spec(STEPS.copy, CopyInput, CopyState),
  store: StepDefinitions.spec(STEPS.store, StoreInput, StoreState),
  stop: StepDefinitions.spec(STEPS.stop, VolumeInput, StopState),
  start: StepDefinitions.spec(STEPS.start, StartInput, Schema.Never),
  check: StepDefinitions.spec(
    STEPS.check,
    RestoreInput,
    Schema.Struct({ phase: Schema.Literal("checked") }),
  ),
  replace: StepDefinitions.spec(STEPS.replace, RestoreInput, ReplaceState),
};
