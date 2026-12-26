import { Ownership } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { objectName, Label } from "@alloco/runtime/engine/Labels.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import { SMALL_LIMITS } from "@alloco/runtime/worker/WorkerSpecs.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import type { Check } from "./HostChecks.ts";

/**
 * The seccomp guard probe's answer: `inconclusive` when no `SECCOMP_GUARD` line could be judged (the
 * container could not run, timed out, or crashed), which keeps the last verdict.
 */
export interface SeccompGuardVerdict {
  readonly outcome: "passed" | "failed" | "inconclusive";
  readonly found: string;
}

/**
 * Expected output line from the contained worker's `probe`: verifies `prefix-eperm` blocks
 * quota-escape ioctls (`FS_IOC_FSSETXATTR`, `FS_IOC_SETFLAGS`, `FS_IOC32_SETFLAGS`) with EPERM (1)
 * while allowing benign ioctls (`FIONREAD`, `FS_IOC_FSGETXATTR`), alongside `/proc/self/status`
 * UID, capabilities, NoNewPrivs, and seccomp mode.
 */
export const SECCOMP_GUARD_OK_LINE =
  "SECCOMP_GUARD fionread=ok fssetxattr=1 setflags=1 setflags32=1 fsgetxattr=ok uid=1000 caps=0000000000000000 nnp=1 seccomp=2";

const PROBE_UID = Ownership.containerUid(1000);

const PROBE_GID = Ownership.containerGid(1000);

const PROBE_TIMEOUT = Duration.seconds(15);

const decoder = new TextDecoder("utf-8");

const seccompGuardFailure = (reason: string): SeccompGuardVerdict => ({
  outcome: "failed",
  found: `seccomp guard probe failed: ${reason}`,
});

const unanswered = (reason: string): SeccompGuardVerdict => ({
  outcome: "inconclusive",
  found: `seccomp guard probe did not answer: ${reason}`,
});

const guardFields = (line: string) => {
  const fields = new Map<string, string>();
  for (const token of Arr.drop(Str.split(Str.trim(line), " "), 1)) {
    const eq = token.indexOf("=");
    if (eq > 0) fields.set(token.slice(0, eq), token.slice(eq + 1));
  }
  return fields;
};

const guardFailure = (fields: ReadonlyMap<string, string>): string | undefined => {
  if (fields.get("fionread") !== "ok") {
    return `positive control FIONREAD did not succeed (${fields.get("fionread") ?? "missing"})`;
  }
  const fsgetxattr = fields.get("fsgetxattr");
  if (fsgetxattr === undefined || fsgetxattr === "1") {
    return `positive control FS_IOC_FSGETXATTR was blocked or missing (${fsgetxattr ?? "missing"})`;
  }
  for (const key of ["fssetxattr", "setflags", "setflags32"] as const) {
    if (fields.get(key) !== "1") {
      return `${key} was not blocked with EPERM (${fields.get(key) ?? "missing"})`;
    }
  }
  const expected = [
    ["uid", "1000", "uid 1000"],
    ["caps", "0000000000000000", "empty CapEff"],
    ["nnp", "1", "NoNewPrivs=1"],
    ["seccomp", "2", "Seccomp=2"],
  ] as const;
  for (const [key, value, wanted] of expected) {
    if (fields.get(key) !== value) return `expected ${wanted}, got ${fields.get(key) ?? "missing"}`;
  }
  return undefined;
};

/** Only a `SECCOMP_GUARD` line showing a check failing fails the guard. */
export const parseSeccompGuardOutput = (exitCode: number, logs: string): SeccompGuardVerdict => {
  const line = Arr.findFirst(Str.split(logs, "\n"), Str.startsWith("SECCOMP_GUARD "));
  if (Option.isNone(line)) {
    return unanswered(
      exitCode === 0
        ? "probe produced no SECCOMP_GUARD result"
        : `probe exited with code ${exitCode} before its SECCOMP_GUARD result`,
    );
  }
  const failure = guardFailure(guardFields(line.value));
  if (failure !== undefined) return seccompGuardFailure(failure);
  if (exitCode !== 0) return unanswered(`probe exited with code ${exitCode}`);
  return {
    outcome: "passed",
    found:
      "seccomp guard probe passed (blocked quota ioctls returned EPERM; positive control allowed; uid/caps/NNP/seccomp verified)",
  };
};

const VERDICT_KEPT = (verdict: Option.Option<boolean>) =>
  Option.match(verdict, {
    onNone: () => "no earlier probe answered",
    onSome: (allowed) => `kept the last verdict: hard quotas ${allowed ? "on" : "off"}`,
  });

const UNTESTED = "The system call filter could not be tested";

export const seccomp = (
  guard: SeccompGuardVerdict,
  verdict: Option.Option<boolean>,
  quotasSupported: boolean,
): Check => {
  const base = { id: "seccomp", title: "System call filter", found: guard.found };
  if (guard.outcome === "passed") {
    return {
      ...base,
      status: "pass",
      effect: "Alloco's seccomp guard applies to every container.",
      fix: null,
    };
  }
  if (guard.outcome === "failed") {
    return {
      ...base,
      status: "degraded",
      title: "The system call filter does not work",
      effect:
        "The seccomp guard cannot apply: hard project quotas stay off even on a quota filesystem.",
      fix: [{ text: "Install a runc built with libseccomp, on a kernel with seccomp enabled." }],
    };
  }
  const fix = [
    {
      text: "Check that containerd can create and run containers from Alloco's image, then check again.",
    },
  ];
  if (!quotasSupported) {
    return {
      ...base,
      status: "degraded",
      title: UNTESTED,
      found: `${guard.found}; hard quotas are off: the volumes filesystem has no project quotas`,
      effect: "Hard project quotas stay off whatever the probe answers.",
      fix,
    };
  }
  return {
    ...base,
    status: "degraded",
    title: UNTESTED,
    found: `${guard.found}; ${VERDICT_KEPT(verdict)}`,
    effect: Option.isNone(verdict)
      ? "Preparing a new volume or a Git build's disk fails until the probe answers."
      : "Hard project quotas stay as the last answer left them until the probe answers again.",
    fix,
  };
};

interface SeccompGuardDependencies {
  readonly workerImage: string | undefined;
}

export const makeSeccompGuard = Effect.fnUntraced(function* ({
  workerImage,
}: SeccompGuardDependencies) {
  const engine = yield* Engine;

  const probeSeq = yield* Ref.make(0);

  const startedAt = yield* Clock.currentTimeMillis;

  const probeRun = String(startedAt);

  const probePrefix = `${objectName(engine.installation, "seccomp-probe")}.`;

  const inFlight = new Set<string>();

  /** Removes leftover probe containers from interrupted runs or lost create responses. */
  const sweepProbes = (only?: string) =>
    engine.listContainers({ [Label.kind]: "helper" }).pipe(
      Effect.flatMap((found) =>
        Effect.forEach(
          Arr.filter(found, (container) =>
            only === undefined
              ? Str.startsWith(probePrefix)(container.name) && !inFlight.has(container.name)
              : container.name === only,
          ),
          (leftover) => engine.removeContainer(leftover.id, { force: true }).pipe(Effect.ignore),
          { concurrency: 1, discard: true },
        ),
      ),
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        () => Effect.void,
      ),
    );

  const runWorkerProbe = Effect.fn("NodeProbe.runWorkerProbe")(function* (
    now: number,
  ): Effect.fn.Return<SeccompGuardVerdict, EngineOffline> {
    yield* sweepProbes();
    if (workerImage === undefined) {
      return { outcome: "passed", found: "the engine filters system calls with seccomp" };
    }
    const seq = yield* Ref.updateAndGet(probeSeq, (n) => n + 1);
    const name = objectName(
      engine.installation,
      "seccomp-probe",
      probeRun,
      String(now),
      String(seq),
    );
    inFlight.add(name);
    // Register name-based cleanup before create so interrupted or lost responses leave no container behind.
    return yield* probeIn(name, workerImage).pipe(
      Effect.ensuring(
        sweepProbes(name).pipe(
          Effect.ignore,
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(name);
            }),
          ),
        ),
      ),
    );
  });

  const probeIn = Effect.fn("NodeProbe.probeIn")(function* (
    name: string,
    image: string,
  ): Effect.fn.Return<SeccompGuardVerdict, EngineOffline> {
    const created = yield* engine
      .createContainer({
        name,
        kind: "helper",
        readOnlyRootfs: true,
        image,
        user: { uid: PROBE_UID, gid: PROBE_GID },
        entrypoint: AllocoWorker.WORKER_ENTRYPOINT,
        cmd: ["probe"],
        resources: SMALL_LIMITS,
        mounts: [],
        network: { mode: "none" },
      })
      .pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error._tag !== "EngineOffline",
          () => Effect.succeedNone,
        ),
      );
    if (Option.isNone(created)) return unanswered("could not create probe container");
    const containerId = created.value;
    return yield* Effect.gen(function* () {
      yield* engine.startContainer(containerId);
      const waited = yield* engine
        .waitContainer(containerId)
        .pipe(Effect.timeoutOption(PROBE_TIMEOUT));
      if (Option.isNone(waited)) {
        yield* engine.killContainer(containerId).pipe(Effect.ignore);
        return unanswered("probe container timed out");
      }
      const chunks = yield* engine.logs(containerId).pipe(
        Stream.map((output) => decoder.decode(output.chunk)),
        Stream.runCollect,
      );
      return parseSeccompGuardOutput(waited.value.exitCode, Arr.join(chunks, ""));
    }).pipe(
      Effect.catchIf(
        (error) => error._tag !== "EngineOffline",
        (error) => Effect.succeed(unanswered(error.message)),
      ),
      Effect.catchIf(
        (error) => error.containerId !== undefined,
        (error) => Effect.succeed(unanswered(error.message)),
      ),
    );
  });

  return { runWorkerProbe };
});
