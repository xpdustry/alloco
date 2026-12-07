import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import type { CreateBody } from "#engine/Hardening.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import { EXIT_REFUSED } from "#worker/contained/Protocol.ts";

import { SECCOMP_GUARD_OK_LINE } from "./NodeProbe.ts";

const PROBED = `${SECCOMP_GUARD_OK_LINE}\n${AllocoWorker.RESULT_PREFIX}{"status":"ok"}\n`;

/** Simulates successful exits for build workers and `probe` workers on the fake engine. */
export const succeeded = (
  body: CreateBody,
): Option.Option<{ readonly exitCode: number; readonly logs: string }> =>
  Option.orElse(FakeBuildKit.succeeded(body), () =>
    AllocoWorker.isWorker(body.Entrypoint) && body.Cmd?.[0] === "probe"
      ? Option.some({ exitCode: 0, logs: PROBED })
      : Option.none(),
  );

const ExtractJob = Schema.Struct({ replace: Schema.Boolean });
const decodeExtract = Schema.decodeUnknownOption(Schema.fromJsonString(ExtractJob));
const REFUSED_REPLACING = `${AllocoWorker.RESULT_PREFIX}{"status":"refused","detail":"1 entry of the archive already exists in the volume","exists":true,"entries":1}\n`;

/** Simulates a no-replace extraction conflict (matching `worker/contained/NoReplace.test.ts`). */
export const refusesReplacing = (
  body: CreateBody,
): Option.Option<{ readonly exitCode: number; readonly logs: string }> =>
  AllocoWorker.isWorker(body.Entrypoint) &&
  body.Cmd?.[0] === "extract" &&
  Option.exists(decodeExtract(body.Cmd[1]), (job) => !job.replace)
    ? Option.some({ exitCode: EXIT_REFUSED, logs: REFUSED_REPLACING })
    : Option.none();
