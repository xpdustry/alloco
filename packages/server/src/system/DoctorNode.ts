/**
 * Inspects the node container for `alloco recover doctor` when the Docker socket is available,
 * checking its restart policy and whether `docker logs` has fallen behind the node's own log file.
 */
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { SelfContainers } from "#engine/SelfContainers.ts";
import * as LogFile from "#host/LogFile.ts";
import * as NodeContainer from "#lifecycle/NodeContainer.ts";

import { readSettings } from "./UpdateParts.ts";

export interface Problem {
  readonly code: "node-restart-policy" | "docker-log-cut-short";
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
    readonly dockerLogEndsAt: number | null;
  } | null;
  readonly problems: ReadonlyArray<Problem>;
}

/**
 * Threshold for flagging truncated Docker logs. Docker and the node log file receive each line
 * together and readiness probes log every 30 seconds, so a gap beyond 1 minute means Docker's log
 * stopped recording.
 */
const CUT_SHORT_AFTER = Duration.minutes(1);

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

export const logsCommand = "alloco recover logs";

const cutShort = (name: string, dockerEndsAt: number | null, newestAt: number): Problem => ({
  code: "docker-log-cut-short",
  what: `\`docker logs ${name}\` ${dockerEndsAt === null ? "has no entries" : `stops at ${iso(dockerEndsAt)}`}. The node logged until ${iso(newestAt)}. Docker's log is incomplete.`,
  fix: `Read the full log with \`${logsCommand}\`. To reset Docker's log, delete its recorded entries: sudo truncate -s 0 "$(docker inspect --format '{{.LogPath}}' ${name})"`,
});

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
        dockerLogEndsAt: null,
      },
      problems: [],
    };
    return report;
  }
  const container = found.success.value;
  const dockerLogEndsAt = yield* engine.value.lastLogAt(container.id).pipe(
    Effect.map(Option.getOrNull),
    Effect.orElseSucceed(() => undefined),
  );
  const restart = NodeContainer.restartPolicyProblem({
    name,
    restartPolicy: container.restartPolicy,
  });
  const behind =
    Option.isSome(newest) &&
    dockerLogEndsAt !== undefined &&
    (dockerLogEndsAt === null ||
      newest.value - dockerLogEndsAt > Duration.toMillis(CUT_SHORT_AFTER));
  const report: Report = {
    log,
    container: {
      name,
      state: "found",
      restartPolicy: container.restartPolicy,
      dockerLogEndsAt: dockerLogEndsAt ?? null,
    },
    problems: [
      ...Option.match(restart, {
        onNone: () => [],
        onSome: (problem): ReadonlyArray<Problem> => [{ code: "node-restart-policy", ...problem }],
      }),
      ...(behind && Option.isSome(newest)
        ? [cutShort(name, dockerLogEndsAt ?? null, newest.value)]
        : []),
    ],
  };
  return report;
});
