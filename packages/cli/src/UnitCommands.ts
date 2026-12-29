import { Exec, Ids, RunLogQueries, type Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Flag } from "effect/cli";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import { CliExit, usage } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Durations from "./Durations.ts";

export const unitArgument = Argument.String("unit").pipe(
  Argument.withSchema(Ids.UnitId),
  Argument.withDescription("Server ID (unt_...)"),
);

const logLines = (lines: Runtime.RunLogs["lines"]) =>
  Arr.map(lines, ({ stream, text }) => Render.program(`${stream === "stdin" ? "> " : ""}${text}`));

export const logs = Calls.command(
  "logs",
  "Print what a run wrote to its console: RUN, or the newest run that kept output",
  {
    unit: unitArgument,
    run: Argument.String("run").pipe(Argument.withSchema(Ids.RunId), Argument.optional),
    limit: Flag.Int("limit").pipe(Flag.withDescription("Newest lines to return"), Flag.optional),
  },
  Effect.fn("Units.logs")(function* ({ unit, run, limit }) {
    const api = yield* Client.connect;
    const read = Option.isSome(run)
      ? {
          runId: run.value,
          ...(yield* api.runtime.readRunLogs({
            params: { unitId: unit, runId: run.value },
            query: Option.isSome(limit) ? { limit: limit.value } : {},
          })),
        }
      : yield* RunLogQueries.latestRunLogs(api, unit, Option.getOrUndefined(limit));
    yield* Calls.print(read, [
      ...(read.runId === null ? ["(this server has not run yet)"] : []),
      ...(read.truncated ? ["(earlier lines of this run were cut)"] : []),
      ...logLines(read.lines),
    ]);
  }),
);

/** What `timeout(1)` exits with when its command ran out of time. */
const TIMED_OUT = 124;

/** `KEY=VALUE`, or `KEY` alone to read it where alloco runs. Never repeats what was typed. */
const envEntry = Effect.fn("Units.envEntry")(function* (given: string) {
  const [, key, value] = /^([A-Za-z_]\w{0,127})(?:=(.*))?$/su.exec(given) ?? [];
  if (key === undefined) return yield* usage("--env: expected KEY=VALUE, or KEY alone");
  if (value !== undefined) return { key, value };
  const read = yield* Effect.catch(Config.String(key), () =>
    usage("--env: a KEY alone must be a variable set where alloco runs"),
  );
  return { key, value: read };
});

/** A program's output, byte for byte unless a terminal would be the one to read it. */
const passOn = Effect.fn("Units.passOn")(function* (text: string, to: "stdout" | "stderr") {
  if (text === "") return;
  if (yield* to === "stdout" ? Render.Interactive : Render.InteractiveErr) {
    const line = Render.program(text.replace(/\n$/u, ""));
    return yield* to === "stdout" ? Render.out(line) : Render.err(line);
  }
  const stdio = yield* Stdio.Stdio;
  yield* Stream.run(Stream.make(text), stdio[to]({ endOnDone: false }));
});

export const exec = Calls.command(
  "exec",
  "Run a command in a running server's container and exit with its exit code (124 if it ran out of time)",
  {
    unit: unitArgument,
    command: Argument.String("command").pipe(
      Argument.withDescription("Program and arguments, after --; no shell, wrap in sh -c for one"),
      Argument.atLeast(1),
    ),
    workdir: Flag.String("workdir").pipe(
      Flag.withDescription("Directory to run in"),
      Flag.optional,
    ),
    env: Flag.String("env").pipe(
      Flag.withMetavar("KEY[=VALUE]"),
      Flag.withDescription("Variable to add; KEY alone reads $KEY, as for a secret (repeatable)"),
      Flag.atLeast(0),
    ),
    limit: Flag.String("time-limit").pipe(
      Flag.withMetavar("DURATION"),
      Flag.withDescription("Kill the command after this long (default 1m)"),
      Flag.optional,
    ),
  },
  Effect.fn("Units.exec")(function* ({ unit, command, workdir, env, limit }) {
    const seconds = Option.map(limit, Durations.secondsIn);
    if (Option.exists(seconds, Number.isNaN)) {
      return yield* usage(`--time-limit: expected ${Durations.EXAMPLE}`);
    }
    const entries = yield* Effect.forEach(env, envEntry, { concurrency: 1 });
    const api = yield* Client.connect;
    const result: Exec.ExecResult = yield* api.console.execInUnit({
      params: { unitId: unit },
      payload: {
        cmd: command,
        env: entries,
        ...(Option.isSome(workdir) ? { workdir: workdir.value } : {}),
        ...(Option.isSome(seconds) ? { timeoutMs: seconds.value * 1000 } : {}),
      },
    });
    if (yield* Settings.Json) {
      yield* Render.json(result);
    } else {
      yield* passOn(result.stdout, "stdout");
      yield* passOn(result.stderr, "stderr");
      if (result.stdoutTruncated || result.stderrTruncated) {
        yield* Render.err("(output past the size limit was dropped)");
      }
      if (result.timedOut) {
        yield* Render.err(
          result.killed
            ? "error: the command ran out of time and was killed"
            : "error: the command ran out of time and may still be running",
        );
      }
    }
    const code = result.timedOut ? TIMED_OUT : (result.exitCode ?? TIMED_OUT);
    if (code !== 0) return yield* CliExit.make({ code });
  }),
);
