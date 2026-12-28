import { Ids, OperationSteps } from "@alloco/contract";
import * as Schema from "effect/Schema";

import * as StepDefinitions from "#ops/StepDefinitions.ts";

import { BackupKind } from "./BackupRecords.ts";
import { StoredDestination } from "./BackupTargets.ts";
import { CopySource, Measured, StorePhase, Unsaved } from "./VolumeMachines.ts";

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

export const CopyState = Schema.Union([
  Schema.TaggedStruct("saving", { unsaved: Unsaved }).pipe(Schema.encodeKeys({ _tag: "phase" })),
  Schema.TaggedStruct("measured", { measured: Measured }).pipe(
    Schema.encodeKeys({ _tag: "phase" }),
  ),
  Schema.TaggedStruct("copied", { source: CopySource }).pipe(Schema.encodeKeys({ _tag: "phase" })),
]);

/** The backup row can be deleted while the store step is still pruning older backups. */
export const StoreState = Schema.Struct({ phase: StorePhase });

/** Every mounter that wants to run, as `stop` found it: `stopped` had no live container. */
const StopState = Schema.Struct({
  mounters: Schema.Array(
    Schema.Struct({ unit: Ids.UnitId, state: Schema.Literals(["running", "paused", "stopped"]) }),
  ),
});

export type Mounter = (typeof StopState.Type)["mounters"][number];

const ReplaceState = Schema.Union([
  Schema.TaggedStruct("fetched", {}).pipe(Schema.encodeKeys({ _tag: "phase" })),
  Schema.TaggedStruct("replaced", {}).pipe(Schema.encodeKeys({ _tag: "phase" })),
  Schema.TaggedStruct("writing", { attempt: Schema.Int }).pipe(
    Schema.encodeKeys({ _tag: "phase" }),
  ),
]);

export type ReplacePhase = (typeof ReplaceState.Type)["_tag"];

const CheckState = Schema.Struct({ phase: Schema.Literal("checked") });

export const specs = {
  copy: StepDefinitions.spec(STEPS.copy, CopyInput, CopyState),
  store: StepDefinitions.spec(STEPS.store, StoreInput, StoreState),
  stop: StepDefinitions.spec(STEPS.stop, VolumeInput, StopState),
  start: StepDefinitions.spec(STEPS.start, StartInput, Schema.Never),
  check: StepDefinitions.spec(STEPS.check, ReplaceInput, CheckState),
  replace: StepDefinitions.spec(STEPS.replace, ReplaceInput, ReplaceState),
};
