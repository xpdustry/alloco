/** Runs one command inside a unit's running container for a caller allowed `console.exec`. */
import { Exec, type Ids } from "@alloco/contract";
import * as Bounded from "@alloco/core/fibers/Bounded.ts";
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

import { Authorizer, type RunFailure } from "#access/Authorizer.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { Conflict, Invalid } from "#store/StoreErrors.ts";

import { appendHistory } from "./reconciler/ReconcileRows.ts";

/**
 * Set to the command's history entry ID on every command, so a timed-out one, and what it
 * started, can be found again.
 */
export const MARKER = Exec.EXEC_MARKER;

/**
 * Kills every process whose environment carries `MARKER=$1` until none is left, then exits 0;
 * exits non-zero when it lacks a tool or the processes outlive 20 rounds. The engine cannot signal an
 * exec, and alloco's own container does not share the host's PID namespace, so this runs as
 * another exec.
 */
export const KILL_SCRIPT = `command -v tr >/dev/null && command -v grep >/dev/null || exit 127
round=0
while :; do
  found=0
  for p in /proc/[0-9]*; do
    [ "\${p#/proc/}" = "$$" ] && continue
    if tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qxF "${MARKER}=$1"; then
      kill -KILL "\${p#/proc/}" 2>/dev/null
      found=1
    fi
  done
  [ "$found" = 0 ] && exit 0
  round=$((round + 1))
  [ "$round" -ge 20 ] && exit 1
  sleep 0.1 2>/dev/null || sleep 1
done`;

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

/** Counts commands running per unit and on the node, refusing past the caps instead of queueing. */
const admissions = () => {
  let total = 0;
  const perUnit = new Map<Ids.UnitId, number>();
  const leave = (unitId: Ids.UnitId) =>
    Effect.sync(() => {
      total -= 1;
      const left = (perUnit.get(unitId) ?? 1) - 1;
      if (left === 0) perUnit.delete(unitId);
      else perUnit.set(unitId, left);
    });
  return (unitId: Ids.UnitId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const mine = perUnit.get(unitId) ?? 0;
        if (total >= Exec.EXEC_BOUNDS.perNode || mine >= Exec.EXEC_BOUNDS.perUnit) return false;
        total += 1;
        perUnit.set(unitId, mine + 1);
        return true;
      }),
      (admitted) => (admitted ? leave(unitId) : Effect.void),
    );
};

interface Captured {
  readonly parts: Array<Uint8Array>;
  size: number;
  truncated: boolean;
}

const captured = (): Captured => ({ parts: [], size: 0, truncated: false });

const keep = (into: Captured, chunk: Uint8Array, max: number) => {
  const room = max - into.size;
  if (chunk.length > room) into.truncated = true;
  if (room <= 0) return;
  const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
  into.parts.push(part);
  into.size += part.length;
};

const decoder = new TextDecoder();
const textOf = (from: Captured) => decoder.decode(Buffer.concat(from.parts));

interface Shape {
  /**
   * Records the command in the unit's history before it runs, since a command cannot be undone,
   * and refuses `unit_not_running` unless the unit's container runs unpaused, `exec_limit` past
   * the caps, and `invalid_exec` for an env entry naming `MARKER`.
   */
  readonly run: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
    request: Exec.ExecRequest,
  ) => Effect.Effect<Exec.ExecResult, RunFailure<Conflict | Invalid | EngineFailure>>;
}

export class UnitExec extends Context.Service<UnitExec, Shape>()("alloco/units/UnitExec") {}

const make = Effect.gen(function* () {
  const engine = yield* Engine;
  const authorizer = yield* Authorizer;
  const readDb = yield* ReadDb;
  const admit = admissions();

  const runningContainer = (unitId: Ids.UnitId) =>
    readDb.read(AppliedContainers.of(unitId)).pipe(
      Effect.flatMap((recorded) =>
        recorded === null
          ? Effect.fail(NOT_RUNNING)
          : engine
              .inspectContainer(ContainerId.make(recorded))
              .pipe(Effect.catchTags({ EngineNotFound: () => Effect.fail(NOT_RUNNING) })),
      ),
      Effect.flatMap((seen) =>
        seen.labels[Label.unit] === unitId &&
        seen.labels[Label.kind] === "server" &&
        seen.state.running &&
        !seen.state.paused
          ? Effect.succeed(seen.id)
          : Effect.fail(NOT_RUNNING),
      ),
    );

  /**
   * The first state `inspect` reports that satisfies `done` within `within`, inspects included;
   * `None` past it or once an inspect fails.
   */
  const awaitState = Effect.fnUntraced(
    function* (
      inspect: Effect.Effect<ExecState, EngineFailure>,
      done: (state: ExecState) => boolean,
      _within: Duration.Duration,
    ) {
      for (;;) {
        const state = yield* Effect.option(inspect);
        if (Option.isNone(state) || done(state.value)) return state;
        yield* Effect.sleep(POLL);
      }
    },
    (polled, _inspect, _done, within) =>
      polled.pipe(Effect.timeoutOption(within), Effect.map(Option.flatten)),
  );

  /**
   * The command's state once it ended, within a second. Only an exit code tells an ended command
   * from one the engine has yet to start: both report `running: false`.
   */
  const ended = (inspect: Effect.Effect<ExecState, EngineFailure>) =>
    awaitState(inspect, (state) => state.exitCode !== null, EXIT_WAIT);

  /**
   * Waits up to 5 s for the command to have a process or to have ended: the engine answers a start
   * before it starts the command, and starts it even when nobody listens any more.
   */
  const begun = (inspect: Effect.Effect<ExecState, EngineFailure>) =>
    Effect.asVoid(
      awaitState(inspect, (state) => state.pid !== null || state.exitCode !== null, START_WAIT),
    );

  /** Whether the killer confirmed no process carrying `marker` is left; `false` on any failure. */
  const kill = (containerId: ContainerId, marker: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const killer = yield* engine.exec(containerId, {
          cmd: ["/bin/sh", "-c", KILL_SCRIPT, "sh", marker],
        });
        yield* Bounded.drain(killer.output);
        const state = yield* ended(killer.inspect);
        return Option.isSome(state) && state.value.exitCode === 0;
      }),
    ).pipe(
      Effect.timeout(KILL_TIMEOUT),
      Effect.catchCause(() => Effect.succeed(false)),
    );

  const exitCodeOf = (inspect: Effect.Effect<ExecState, EngineFailure>) =>
    Effect.map(ended(inspect), (state) => (Option.isSome(state) ? state.value.exitCode : null));

  /** Whether the killer confirmed the marked processes gone, and the command's exec has ended. */
  const confirmedKill = (
    containerId: ContainerId,
    marker: string,
    inspect: Effect.Effect<ExecState, EngineFailure>,
  ) =>
    begun(inspect).pipe(
      Effect.andThen(kill(containerId, marker)),
      Effect.flatMap((done) =>
        done ? Effect.map(ended(inspect), Option.isSome) : Effect.succeed(false),
      ),
    );

  const execute = Effect.fnUntraced(function* (
    containerId: ContainerId,
    request: Exec.ExecRequest,
    marker: string,
  ) {
    const started = yield* Clock.currentTimeMillis;
    const max = request.maxOutputBytes ?? Exec.EXEC_BOUNDS.outputBytes.max;
    const timeout = request.timeoutMs ?? Exec.EXEC_BOUNDS.timeoutMs.default;
    const streams = { stdout: captured(), stderr: captured() };
    const start = engine
      .exec(containerId, {
        cmd: request.cmd,
        env: [
          ...Arr.map(request.env ?? [], ({ key, value }) => `${key}=${value}`),
          `${MARKER}=${marker}`,
        ],
        ...(request.workdir === undefined ? {} : { workingDir: request.workdir }),
      })
      .pipe(
        Effect.catchTags({
          EngineConflict: () => Effect.fail(NOT_RUNNING),
          EngineNotFound: () => Effect.fail(NOT_RUNNING),
        }),
        // Without the exec's ID, the marker is all that finds a command the engine may yet start.
        Effect.onError(() => Effect.asVoid(kill(containerId, marker))),
      );
    // The start is not cut short, since the engine runs a command it took whether or not anyone
    // listens; the engine bounds it instead. A caller that disconnects, or a stream that fails,
    // must not leave the command running: admission is held until this cleanup ends.
    return yield* Effect.acquireUseRelease(
      start,
      Effect.fnUntraced(function* (session) {
        const drained = yield* Bounded.each(session.output, (chunk: OutputChunk) =>
          Effect.sync(() => keep(streams[chunk.stream], chunk.chunk, max)),
        ).pipe(Effect.timeoutOption(Duration.millis(timeout)));
        const timedOut = Option.isNone(drained);
        const exitCode = timedOut ? null : yield* exitCodeOf(session.inspect);
        const killed = timedOut
          ? yield* confirmedKill(containerId, marker, session.inspect)
          : false;
        const finished = yield* Clock.currentTimeMillis;
        const result: Exec.ExecResult = {
          exitCode,
          timedOut,
          stdout: textOf(streams.stdout),
          stderr: textOf(streams.stderr),
          stdoutTruncated: streams.stdout.truncated,
          stderrTruncated: streams.stderr.truncated,
          killed,
          durationMs: Math.max(0, finished - started),
        };
        return result;
      }),
      (session, exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : Effect.asVoid(confirmedKill(containerId, marker, session.inspect)),
    );
  });

  const run: Shape["run"] = Effect.fn("UnitExec.run")(function* (principal, unitId, request) {
    const proof = yield* authorizer.authorize(principal, "console.exec", { unit: unitId });
    if (Arr.some(request.env ?? [], (entry) => entry.key === MARKER)) {
      return yield* RESERVED;
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        if (!(yield* admit(unitId))) return yield* AT_LIMIT;
        const containerId = yield* runningContainer(unitId);
        const at = yield* Clock.currentTimeMillis;
        const filed = yield* authorizer.record(proof, (authorized) =>
          Effect.map(
            appendHistory({
              unitId: authorized.targets.unit,
              actor: PrincipalLoader.actorKey(authorized.actor),
              verb: "unit.exec",
              detail: filedDetail(request),
              at,
            }),
            (event) => ({ result: event.resourceId, events: [event] }),
          ),
        );
        return yield* execute(containerId, request, filed);
      }),
    );
  });

  return UnitExec.of({ run });
});

export const layer = Layer.effect(UnitExec, make);
