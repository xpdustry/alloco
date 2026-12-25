/**
 * Backup runs `copy`, then `store`. Neither changes data in place, so a failure ends the operation `failed`.
 *
 * Restore runs `check`, `stop`, a safety backup, `replace`, then `start`. A restore that ends before
 * `replace` writes has changed nothing, and cleanup restores the mounters. A restore that ends later
 * leaves them stopped and pins its safety backup until a person decides.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as StepDefinitions from "#ops/StepDefinitions.ts";
import * as VolumeMounters from "#units/VolumeMounters.ts";

import { scratchRootOf, makeBackupScratch } from "./BackupScratch.ts";
import { type specs, STEPS } from "./BackupStepStates.ts";
import { DEFAULT_BACKUPS_DIR, resolver } from "./BackupTargets.ts";
import { makeCopyStep } from "./CopyStep.ts";
import { makeReplaceStep } from "./ReplaceStep.ts";
import { makeRestoreCheck } from "./RestoreCheck.ts";
import { makeRestoreMounters } from "./RestoreMounters.ts";
import { deleter } from "./StoredBackups.ts";
import { makeStoreStep } from "./StoreStep.ts";

interface Shape {
  readonly steps: StepDefinitions.HandlerMap<(typeof specs)[keyof typeof specs]>;
}

export class BackupSteps extends Context.Service<BackupSteps, Shape>()(
  "alloco/backups/BackupSteps",
) {}

export interface Options {
  readonly volumesDir?: string;
  readonly backupsDir?: string;
}

const make = Effect.fn("BackupSteps.make")(function* (options: Options = {}) {
  const resolve = yield* resolver;
  const { remove: deleteBackup } = yield* deleter;
  const writers = yield* VolumeMounters.make;
  const { resumeAll } = writers;
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const scratchRoot = scratchRootOf(options.volumesDir);
  const { prepared, unitsOf, discardAbandonedScratch } = yield* makeBackupScratch({ scratchRoot });
  const { putBackUnreplaced, restoreQuiet, stop, start } = yield* makeRestoreMounters({
    unitsOf,
    prepared,
    writers,
  });
  const { copy } = yield* makeCopyStep({
    scratchRoot,
    prepared,
    writers,
    unitsOf,
    resumeAll,
    discardAbandonedScratch,
    putBackUnreplaced,
  });
  const { storeStep } = yield* makeStoreStep({
    scratchRoot,
    deleteBackup,
    backupsDir,
    resolve,
    discardAbandonedScratch,
    putBackUnreplaced,
  });
  const { restoreJob, sourceOf, staged, fetch, finished, check } = yield* makeRestoreCheck({
    resolve,
    backupsDir,
    scratchRoot,
    prepared,
    discardAbandonedScratch,
  });
  const { replace } = yield* makeReplaceStep({
    prepared,
    restoreJob,
    sourceOf,
    scratchRoot,
    restoreQuiet,
    writers,
    staged,
    fetch,
    finished,
    discardAbandonedScratch,
    putBackUnreplaced,
  });

  return BackupSteps.of({
    steps: {
      [STEPS.copy]: copy,
      [STEPS.store]: storeStep,
      [STEPS.check]: check,
      [STEPS.stop]: stop,
      [STEPS.replace]: replace,
      [STEPS.start]: start,
    },
  });
});

export const layer = (options?: Options) => Layer.effect(BackupSteps, make(options));
