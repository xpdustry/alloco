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

import * as VolumeMounters from "#units/VolumeMounters.ts";

import { makeBackupCopySteps } from "./BackupCopySteps.ts";
import { scratchRootOf, makeBackupScratch } from "./BackupScratch.ts";
import { STEPS } from "./BackupStepStates.ts";
import { DEFAULT_BACKUPS_DIR, resolver } from "./BackupTargets.ts";
import { makeRestoreSteps } from "./RestoreSteps.ts";
import { deleter } from "./StoredBackups.ts";

export interface Options {
  readonly volumesDir?: string;
  readonly backupsDir?: string;
}

const make = Effect.fn("BackupSteps.make")(function* (options: Options = {}) {
  const resolve = yield* resolver;
  const { remove: deleteBackup } = yield* deleter;
  const writers = yield* VolumeMounters.make;
  const backupsDir = options.backupsDir ?? DEFAULT_BACKUPS_DIR;
  const scratchRoot = scratchRootOf(options.volumesDir);
  const scratch = yield* makeBackupScratch({ scratchRoot });
  const { putBack, check, stop, replace, start } = yield* makeRestoreSteps({
    scratchRoot,
    backupsDir,
    resolve,
    scratch,
    writers,
  });
  const { copy, storeStep } = yield* makeBackupCopySteps({
    scratchRoot,
    backupsDir,
    resolve,
    deleteBackup,
    scratch,
    writers,
    putBack,
  });

  return {
    steps: {
      [STEPS.copy]: copy,
      [STEPS.store]: storeStep,
      [STEPS.check]: check,
      [STEPS.stop]: stop,
      [STEPS.replace]: replace,
      [STEPS.start]: start,
    },
  };
});

export class BackupSteps extends Context.Service<
  BackupSteps,
  Effect.Success<ReturnType<typeof make>>
>()("alloco/backups/BackupSteps") {}

export const layer = (options?: Options) => Layer.effect(BackupSteps, make(options));
