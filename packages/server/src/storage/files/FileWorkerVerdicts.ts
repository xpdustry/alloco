/**
 * What a Files worker's end means for the caller: nothing (it did what was asked), or the refusal
 * its operation fails with, naming paths as the unit's container sees them.
 */
import type { Ids } from "@alloco/contract";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { Conflict } from "#store/StoreErrors.ts";

import {
  CompressionStopped,
  CompressionUnconfirmed,
  FilesExist,
  FilesHelperFailed,
  FilesNotFound,
  FilesOverDiskLimit,
  FilesPathRefused,
  OverLimit,
} from "../StorageErrors.ts";
import type { FilesRefusal } from "./FileProblems.ts";

export const HelperResult = Schema.Struct({ exitCode: Schema.Int, output: Schema.String });
export type HelperResult = typeof HelperResult.Type;

export const ArchiveOutcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("ok") }),
  Schema.Struct({ outcome: Schema.Literal("over_limit"), ...OverLimit }),
  Schema.Struct({ outcome: Schema.Literal("refused"), detail: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("exists"), entries: Schema.Int }),
  Schema.Struct({ outcome: Schema.Literal("symlinked") }),
  Schema.Struct({ outcome: Schema.Literal("stopped") }),
  Schema.Struct({ outcome: Schema.Literal("unconfirmed"), output: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("failed"), exitCode: Schema.Int, output: Schema.String }),
]);
export type ArchiveOutcome = typeof ArchiveOutcome.Type;

/** Matches the worker's `/v` mount prefix so error output can be rewritten to the container path. */
const VOLUME_PATH = /(^|[\s'"`(])\/v(?=[/\s'"`):]|$)/gmu;

export const inContainer = (output: string, mount: string) =>
  output.replaceAll(VOLUME_PATH, (_, before: string) => `${before}${mount}`);

const said = (output: string) =>
  Str.trim(
    Arr.join(
      Arr.filter(
        Str.split(output, "\n"),
        (line) => !Str.startsWith(AllocoWorker.RESULT_PREFIX)(Str.trim(line)),
      ),
      "\n",
    ),
  );

/** The container paths a rename or removal names: what it acts on, where it lands, the mount. */
export interface HelperPaths {
  readonly path: string;
  readonly target: string;
  readonly mount: string;
}

export const helperRefusal = (
  result: HelperResult,
  paths: HelperPaths,
): FilesRefusal | undefined => {
  const verdict = Option.getOrUndefined(AllocoWorker.resultOf(result.output));
  if (verdict?.status === "ok" && result.exitCode === 0) return undefined;
  if (verdict?.status === "refused") {
    if (verdict.exists === true) {
      return Conflict.make({ code: "already_exists", detail: `${paths.target} already exists.` });
    }
    if (verdict.missing === true) return FilesNotFound.make({ path: paths.path });
    return FilesPathRefused.make({ path: paths.path, reason: verdict.detail ?? "refused" });
  }
  const printed = said(result.output);
  const verdictDetail =
    verdict !== undefined && verdict.status !== "ok" && verdict.status !== "stopped"
      ? (verdict.detail ?? "")
      : "";
  const detail = Arr.filter([verdictDetail, printed], Str.isNonEmpty);
  return FilesHelperFailed.make({
    exitCode: result.exitCode,
    detail: inContainer(
      detail.length === 0 ? `exit ${result.exitCode}` : Arr.join(detail, "\n"),
      paths.mount,
    ),
  });
};

/** The container paths an archive job names: what it refuses, the archive, where it lands. */
export interface ArchivePaths {
  readonly refusedPath: string;
  readonly archivePath: string;
  readonly landsIn: string;
}

export const archiveRefusal = (
  volumeId: Ids.VolumeId,
  outcome: ArchiveOutcome,
  paths: ArchivePaths,
): FilesRefusal | undefined => {
  switch (outcome.outcome) {
    case "ok":
      return undefined;
    case "over_limit": {
      const { outcome: _, ...over } = outcome;
      return FilesOverDiskLimit.make({ volumeId, ...over });
    }
    case "refused":
      return FilesPathRefused.make({ path: paths.refusedPath, reason: outcome.detail });
    case "exists":
      return FilesExist.make({ path: paths.landsIn, entries: outcome.entries });
    case "symlinked":
      return FilesPathRefused.make({
        path: paths.archivePath,
        reason: "it passes through a symbolic link",
      });
    case "stopped":
      return CompressionStopped.make({});
    case "unconfirmed":
      return CompressionUnconfirmed.make({ archive: paths.archivePath, output: outcome.output });
    case "failed":
      return FilesHelperFailed.make({
        exitCode: outcome.exitCode,
        detail: Str.trim(outcome.output),
      });
  }
};
