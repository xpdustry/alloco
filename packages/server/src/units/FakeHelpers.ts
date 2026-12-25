import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { EXIT_REFUSED } from "@alloco/worker/WorkerProtocol.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import { SECCOMP_GUARD_OK_LINE } from "#system/SeccompGuard.ts";

const PROBED = `${SECCOMP_GUARD_OK_LINE}\n${AllocoWorker.RESULT_PREFIX}{"status":"ok"}\n`;

/** Simulates successful exits for build workers and `probe` workers on the fake engine. */
export const succeeded = (
  resolved: Resolved,
): Option.Option<{ readonly exitCode: number; readonly logs: string }> =>
  Option.orElse(FakeBuildKit.succeeded(resolved), () =>
    AllocoWorker.isWorker(resolved.process.entrypoint) && resolved.process.cmd?.[0] === "probe"
      ? Option.some({ exitCode: 0, logs: PROBED })
      : Option.none(),
  );

const ExtractJob = Schema.Struct({ replace: Schema.Boolean });
const decodeExtract = Schema.decodeUnknownOption(Schema.fromJsonString(ExtractJob));
const REFUSED_REPLACING = `${AllocoWorker.RESULT_PREFIX}{"status":"refused","detail":"1 entry of the archive already exists in the volume","exists":true,"entries":1}\n`;

/** Simulates a no-replace extraction conflict (matching `@alloco/worker/NoReplace.test.ts`). */
export const refusesReplacing = (
  resolved: Resolved,
): Option.Option<{ readonly exitCode: number; readonly logs: string }> =>
  AllocoWorker.isWorker(resolved.process.entrypoint) &&
  resolved.process.cmd?.[0] === "extract" &&
  Option.exists(decodeExtract(resolved.process.cmd[1]), (job) => !job.replace)
    ? Option.some({ exitCode: EXIT_REFUSED, logs: REFUSED_REPLACING })
    : Option.none();
