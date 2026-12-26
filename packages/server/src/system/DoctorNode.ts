import { SelfContainers } from "@alloco/runtime/engine/SelfContainerSpecs.ts";
import * as LogFile from "@alloco/runtime/host/LogFile.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as InstallSettings from "./InstallSettings.ts";
import * as NodeContainer from "./NodeContainer.ts";
import { readSettings } from "./UpdateParts.ts";

export interface Problem {
  readonly code: "node-restart-policy";
  readonly what: string;
  readonly fix: string;
}

export interface Report {
  readonly log: { readonly dir: string; readonly newestAt: number | null };
  /** Null when the engine socket is unavailable or no installed node config exists. */
  readonly container: {
    readonly name: string;
    readonly state: "missing" | "unreachable" | "found";
    readonly restartPolicy: string | null;
  } | null;
  readonly problems: ReadonlyArray<Problem>;
}

export const logsCommand = "alloco recover logs";

export const examine = Effect.fn("DoctorNode.examine")(function* (dataDir: string) {
  const path = yield* Path.Path;
  const dir = path.join(dataDir, LogFile.DIRECTORY);
  const lines = yield* LogFile.read(dir).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const newest = Option.flatMap(Option.fromNullishOr(lines.at(-1)), LogFile.timeOf);
  const log = { dir, newestAt: Option.getOrNull(newest) };
  const engine = yield* Effect.serviceOption(SelfContainers);
  const settings = yield* readSettings(path.join(dataDir, "launch.json")).pipe(Effect.option);
  if (Option.isNone(engine) || Option.isNone(settings)) {
    const report: Report = { log, container: null, problems: [] };
    return report;
  }
  const name = settings.value.name;
  const found = yield* engine.value.inspect(name).pipe(Effect.result);
  if (found._tag === "Failure" || Option.isNone(found.success)) {
    const report: Report = {
      log,
      container: {
        name,
        state: found._tag === "Failure" ? "unreachable" : "missing",
        restartPolicy: null,
      },
      problems: [],
    };
    return report;
  }
  const container = found.success.value;
  const restart = NodeContainer.restartPolicyProblem(
    {
      name,
      restartPolicy: container.restartPolicy,
      watched: container.watched || !container.running,
    },
    InstallSettings.hostCommandOf(dataDir),
  );
  const report: Report = {
    log,
    container: {
      name,
      state: "found",
      restartPolicy: container.restartPolicy,
    },
    problems: [
      ...Option.match(restart, {
        onNone: () => [],
        onSome: (problem): ReadonlyArray<Problem> => [{ code: "node-restart-policy", ...problem }],
      }),
    ],
  };
  return report;
});
