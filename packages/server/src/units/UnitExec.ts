/** Runs one command inside a unit's running container for a caller allowed `console.exec`. */
import { Exec, type Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { EngineFailure } from "@alloco/runtime/engine/EngineErrors.ts";
import {
  ContainerId,
  type ExecState,
  type OutputChunk,
} from "@alloco/runtime/engine/EngineTypes.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { Authorizer } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { appendHistory } from "#ops/HistoryEntries.ts";
import killMarked from "#shell/kill-marked.sh" with { type: "text" };
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";

/**
 * Set to the command's history entry ID on every command, so a timed-out one, and what it
 * started, can be found again.
 */
export const MARKER = Exec.EXEC_MARKER;

/**
 * The engine cannot signal an exec, and alloco's own container does not share the host's PID
 * namespace, so this runs as another exec.
 */
export const killCommand = (marker: string) => [
  "/bin/sh",
  "-c",
  killMarked,
  "sh",
  `${MARKER}=${marker}`,
];

const KILL_TIMEOUT = Duration.seconds(5);
const EXIT_WAIT = Duration.seconds(1);
const START_WAIT = Duration.seconds(5);
const POLL = Duration.millis(50);
const PROGRAM_CHARS = 200;

const NOT_RUNNING = Conflict.make({
  code: "unit_not_running",
  detail: "The server is not running. Start it and try again.",
});

const AT_LIMIT = Conflict.make({
  code: "exec_limit",
  detail: `At most ${Exec.EXEC_BOUNDS.perUnit} commands run at once per server and ${Exec.EXEC_BOUNDS.perNode} per node. Try again once one finishes.`,
});

const RESERVED = Invalid.make({
  code: "invalid_exec",
  detail: `${MARKER} is set by alloco and may not be given.`,
});

const notRunnable = (program: string, workdir: string | undefined) =>
  Invalid.make({
    code: "invalid_exec",
    detail: `The server cannot run ${program}${workdir === undefined ? "" : ` in ${workdir}`}. Check that its image has it and that the server's user may use it.`,
  });

/** What history keeps of a command: never its arguments or values, which may hold secrets. */
const filedDetail = (request: Exec.ExecRequest) => {
  const program = request.cmd[0] ?? "";
  return {
    program: program.length > PROGRAM_CHARS ? `${program.slice(0, PROGRAM_CHARS - 1)}…` : program,
    args: request.cmd.length - 1,
    workdir: request.workdir ?? null,
    timeoutMs: request.timeoutMs ?? Exec.EXEC_BOUNDS.timeoutMs.default,
    envKeys: Arr.join(
      Arr.map(request.env ?? [], (entry) => entry.key),
      " ",
    ),
  };
};

/** Counts the commands under way, per unit and in all, and refuses past the caps. */
const admissions = () => {
  const running: Array<Ids.UnitId> = [];
  return (unitId: Ids.UnitId) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const mine = running.filter((unit) => unit === unitId).length;
        const { perNode, perUnit } = Exec.EXEC_BOUNDS;
        if (running.length >= perNode || mine >= perUnit) return Effect.fail(AT_LIMIT);
        return Effect.sync(() => running.push(unitId));
      }),
      () => Effect.sync(() => running.splice(running.indexOf(unitId), 1)),
    );
};

const decoder = new TextDecoder();

/** Keeps the first `max` bytes of a stream. */
const capture = (max: number) => {
  const parts: Array<Uint8Array> = [];
  let size = 0;
  return {
    keep: (chunk: Uint8Array) => {
      if (size < max) parts.push(chunk.subarray(0, max - size));
      size += chunk.length;
    },
    text: () => decoder.decode(Buffer.concat(parts)),
    isTruncated: () => size > max,
  };
};

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const admit = admissions();

  const runningContainer = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const recorded = yield* readDb.read(AppliedContainers.of(unitId));
    if (recorded === null) return yield* NOT_RUNNING;
    const { id, labels, state } = yield* engine
      .inspectContainer(ContainerId.make(recorded))
      .pipe(Effect.catchTags({ EngineNotFound: () => Effect.fail(NOT_RUNNING) }));
    const isIts = labels[Label.unit] === unitId && labels[Label.kind] === "server";
    return isIts && state.running && !state.paused ? id : yield* NOT_RUNNING;
  });

  /** The first state of the command that is `done`, or `null` if none is within `within`. */
  const awaitState = (
    inspect: Effect.Effect<ExecState, EngineFailure>,
    done: (state: ExecState) => boolean,
    within: Duration.Input,
  ) =>
    inspect.pipe(
      Loops.repeat({ until: done, schedule: Schedule.spaced(POLL) }),
      Effect.timeoutOption(within),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  /**
   * The exit code of a command that ended. Only that tells one from a command the engine has yet
   * to start: both report `running: false`.
   */
  const exitCodeOf = (inspect: Effect.Effect<ExecState, EngineFailure>) =>
    Effect.map(
      awaitState(inspect, ({ exitCode }) => exitCode !== null, EXIT_WAIT),
      (state) => state?.exitCode ?? null,
    );

  /** Whether the killer confirmed that no process with `marker` is left. */
  const kill = (containerId: ContainerId, marker: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const killer = yield* engine.exec(containerId, { cmd: killCommand(marker) });
        yield* Bounded.drain(killer.output);
        return (yield* exitCodeOf(killer.inspect)) === 0;
      }),
    ).pipe(
      Effect.timeout(KILL_TIMEOUT),
      Effect.catchCause(() => Effect.succeed(false)),
    );

  /**
   * Kills a command, and says whether it is known to have ended. The engine answers a start before
   * it starts the command, so this waits for it to have a process first.
   */
  const confirmedKill = Effect.fnUntraced(function* (
    containerId: ContainerId,
    marker: string,
    inspect: Effect.Effect<ExecState, EngineFailure>,
  ) {
    const isBegun = ({ pid, exitCode }: ExecState) => pid !== null || exitCode !== null;
    yield* awaitState(inspect, isBegun, START_WAIT);
    return (yield* kill(containerId, marker)) && (yield* exitCodeOf(inspect)) !== null;
  });

  const execute = Effect.fnUntraced(function* (
    containerId: ContainerId,
    { cmd, env = [], workdir, ...request }: Exec.ExecRequest,
    marker: string,
  ) {
    const started = yield* Clock.currentTimeMillis;
    const max = request.maxOutputBytes ?? Exec.EXEC_BOUNDS.outputBytes.max;
    const timeout = request.timeoutMs ?? Exec.EXEC_BOUNDS.timeoutMs.default;
    const streams = { stdout: capture(max), stderr: capture(max) };
    const start = engine
      .exec(containerId, {
        cmd,
        env: [...Arr.map(env, ({ key, value }) => `${key}=${value}`), `${MARKER}=${marker}`],
        ...(workdir === undefined ? {} : { workingDir: workdir }),
      })
      .pipe(
        Effect.catchTags({
          EngineConflict: () => Effect.fail(NOT_RUNNING),
          EngineNotFound: () => Effect.fail(NOT_RUNNING),
          EngineBadRequest: () => Effect.fail(notRunnable(cmd[0] ?? "", workdir)),
        }),
        // Without the exec's ID, the marker is all that finds a command the engine may yet start.
        Effect.onError(() => kill(containerId, marker)),
      );
    // The start is not cut short: the engine runs a command it took whether or not anyone listens.
    // A caller that leaves must not leave the command running, so its place is held until then.
    return yield* Effect.acquireUseRelease(
      start,
      Effect.fnUntraced(function* ({ output, inspect }) {
        const drained = yield* Bounded.each(output, ({ stream, chunk }: OutputChunk) =>
          Effect.sync(() => streams[stream].keep(chunk)),
        ).pipe(Effect.timeoutOption(Duration.millis(timeout)));
        const timedOut = Option.isNone(drained);
        const exitCode = timedOut ? null : yield* exitCodeOf(inspect);
        const killed = timedOut && (yield* confirmedKill(containerId, marker, inspect));
        const finished = yield* Clock.currentTimeMillis;
        const result: Exec.ExecResult = {
          exitCode,
          timedOut,
          stdout: streams.stdout.text(),
          stderr: streams.stderr.text(),
          stdoutTruncated: streams.stdout.isTruncated(),
          stderrTruncated: streams.stderr.isTruncated(),
          killed,
          durationMs: Math.max(0, finished - started),
        };
        return result;
      }),
      ({ inspect }, exit) =>
        Exit.isSuccess(exit) ? Effect.void : confirmedKill(containerId, marker, inspect),
    );
  });

  /** Files the command in history before it runs, as it cannot be undone, then runs it. */
  const run = Effect.fn("UnitExec.run")(function* (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    request: Exec.ExecRequest,
  ) {
    const proof = yield* authorizer.authorize(principal, "console.exec", { unit: unitId });
    if (request.env?.some(({ key }) => key === MARKER) === true) return yield* RESERVED;
    yield* admit(unitId);
    const containerId = yield* runningContainer(unitId);
    const at = yield* Clock.currentTimeMillis;
    const detail = filedDetail(request);
    const filed = yield* authorizer.record(proof, ({ targets, actor }) =>
      Effect.map(
        appendHistory({
          unitId: targets.unit,
          actor: PrincipalLoader.actorKey(actor),
          verb: "unit.exec",
          detail,
          at,
        }),
        (event) => ({ result: event.resourceId, events: [event] }),
      ),
    );
    return yield* execute(containerId, request, filed);
  }, Effect.scoped);

  return { run };
});

export class UnitExec extends Context.Service<UnitExec, Effect.Success<typeof make>>()(
  "alloco/units/UnitExec",
) {}

export const layer = Layer.effect(UnitExec, make);
