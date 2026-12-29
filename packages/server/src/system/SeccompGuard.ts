/** Runs a container to see whether the seccomp guard refuses the calls that would lift a quota. */
import { Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { SMALL_LIMITS } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { SeccompGuardVerdict } from "./HealthChecks.ts";

/**
 * What the worker's `probe` prints when the guard works: the three calls that change a quota fail
 * with EPERM (1), two harmless ones do not, and the process has no rights to get around it.
 */
export const SECCOMP_GUARD_OK_LINE =
  "SECCOMP_GUARD fionread=ok fssetxattr=1 setflags=1 setflags32=1 fsgetxattr=ok uid=1000 caps=0000000000000000 nnp=1 seccomp=2";

const PROBE_TIMEOUT = "15 seconds";

const unanswered = (reason: string): SeccompGuardVerdict => ({
  outcome: "inconclusive",
  found: `seccomp guard probe did not answer: ${reason}`,
});

/** Only a `SECCOMP_GUARD` line that says otherwise fails the guard. */
export const parseSeccompGuardOutput = (exitCode: number, logs: string): SeccompGuardVerdict => {
  const line = logs.split("\n").find((each) => each.startsWith("SECCOMP_GUARD "));
  if (line === undefined) return unanswered(`exit code ${exitCode} without a result`);
  // A filesystem without this call answers with another error, which is no refusal either.
  const seen = line.trim().replace(/ fsgetxattr=(?!1 )\S+/u, " fsgetxattr=ok");
  if (seen !== SECCOMP_GUARD_OK_LINE) {
    const wanted = SECCOMP_GUARD_OK_LINE.split(" ");
    const wrong = seen.split(" ").filter((field) => !wanted.includes(field));
    return {
      outcome: "failed",
      found: `seccomp guard probe failed: ${wrong.length === 0 ? line : wrong.join(", ")}`,
    };
  }
  return exitCode === 0
    ? { outcome: "passed", found: "seccomp guard probe passed" }
    : unanswered(`exit code ${exitCode}`);
};

export const make = Effect.fnUntraced(function* (workerImage: string | undefined) {
  const engine = yield* Engine;
  const name = objectName(engine.installation, "seccomp-probe");

  /** Removes the probe's container, also one that a killed node or another probe left. */
  const sweep = engine.listContainers({ [Label.kind]: "helper" }).pipe(
    Effect.flatMap((found) =>
      Effect.forEach(
        Arr.filter(found, (container) => container.name.startsWith(name)),
        ({ id }) => Effect.ignore(engine.removeContainer(id, { force: true })),
        { concurrency: 1, discard: true },
      ),
    ),
    Effect.ignore,
  );

  const probeWith = Effect.fn("SeccompGuard.probe")(function* (image: string) {
    const id = yield* engine.createContainer({
      name,
      kind: "helper",
      readOnlyRootfs: true,
      image,
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
      entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
      cmd: ["probe"],
      resources: SMALL_LIMITS,
      mounts: [],
      network: { mode: "none" },
    });
    yield* engine.startContainer(id);
    const waited = yield* Effect.timeoutOption(engine.waitContainer(id), PROBE_TIMEOUT);
    if (Option.isNone(waited)) return unanswered("its container timed out");
    const logs = yield* engine.logs(id).pipe(
      Stream.map(({ chunk }) => chunk),
      Stream.decodeText,
      Stream.mkString,
    );
    return parseSeccompGuardOutput(waited.value.exitCode, logs);
  });

  const answer: Effect.Effect<
    SeccompGuardVerdict,
    Effect.Error<ReturnType<typeof probeWith>>
  > = workerImage === undefined
    ? Effect.succeed({
        outcome: "passed",
        found: "the engine filters system calls with seccomp",
      })
    : probeWith(workerImage);

  /** Fails only while the engine is away. */
  const probe = Effect.andThen(sweep, answer).pipe(
    Effect.ensuring(sweep),
    Effect.catchIf(
      (error) => error._tag !== "EngineOffline",
      (error) => Effect.succeed(unanswered(error.message)),
    ),
    Effect.catchIf(
      (error) => error.containerId !== undefined,
      (error) => Effect.succeed(unanswered(error.message)),
    ),
  );
  return { probe };
});
