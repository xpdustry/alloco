/** Reads the output of each unit's container once, numbers its lines, and hands them on. */
import { Console } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { Engine } from "#engine/Engine.ts";
import type { AttachSession, ContainerId, OutputChunk } from "#engine/EngineTypes.ts";
import type { MaskedText } from "#engine/Masking.ts";

import {
  ConsoleCommandTooLong,
  ConsoleNotAttached,
  ConsoleWaitTimeout,
  ConsoleWriteFailed,
} from "./ConsoleErrors.ts";
import * as Lines from "./ConsoleLines.ts";
import * as Ring from "./ConsoleRingBuffer.ts";

export interface ActiveRun {
  readonly containerId: ContainerId;
  readonly generation: number;
}

/** The lines of one run of a container. */
export interface RunLines extends ActiveRun {
  readonly unitId: string;
  readonly firstSeq: number;
  /** `firstSeq - 1` for a run without output, and `null` while its output is read. */
  readonly lastSeq: number | null;
}

export interface Options extends Omit<Ring.RingOptions, "dir"> {
  readonly consoleDir: string;
  readonly fanOutCapacity?: number;
}

const DEFAULT_FAN_OUT = 1024;
const WRITE_TIMEOUT = Duration.seconds(10);
/** How many runs of a unit stay in memory, for SQLite to take over. */
const KEPT_RUNS = 8;

interface Run extends ActiveRun {
  readonly scope: Scope.Closeable;
  readonly session: AttachSession;
  readonly maskText: (text: string) => MaskedText;
  readonly firstSeq: number;
  newest: number;
  state: "reading" | "flushing" | "ended";
}

interface UnitState {
  /** Every run this process attached, newest last. */
  runs: ReadonlyArray<Run>;
  readonly lines: PubSub.PubSub<Ring.ConsoleLine>;
}

interface RunKey {
  readonly containerId: string;
  readonly generation: number;
}

const isSame = (one: RunKey, other: RunKey) =>
  one.containerId === other.containerId && one.generation === other.generation;

const readingRun = ({ runs }: UnitState) => {
  const run = runs.at(-1);
  return run?.state === "reading" ? run : undefined;
};

const linesOf = (unitId: string, run: Run): RunLines => ({
  unitId,
  containerId: run.containerId,
  generation: run.generation,
  firstSeq: run.firstSeq,
  lastSeq: run.state === "ended" ? run.newest : null,
});

const encoder = new TextEncoder();

const make = Effect.fn("ConsoleBroker.make")(function* (options: Options) {
  const { consoleDir, fanOutCapacity = DEFAULT_FAN_OUT } = options;
  const engine = yield* Engine;
  const ring = yield* Ring.make({ ...options, dir: consoleDir });
  const layerScope = yield* Effect.scope;
  const units = new Map<string, UnitState>();
  const runChanges = yield* PubSub.unbounded<RunLines>();
  /** Never held over a write to stdin, which may wait on the server. */
  const attaching = Lease.keyed(LockOrder.Locks.consoleAttach);
  /** Commands reach the container in the order of their echoes. */
  const writing = Lease.keyed(LockOrder.Locks.consoleStdin);

  const stateOf = Effect.fnUntraced(function* (unitId: string) {
    const lines = yield* PubSub.sliding<Ring.ConsoleLine>(fanOutCapacity);
    const state = units.get(unitId) ?? { runs: [], lines };
    units.set(unitId, state);
    return state;
  });

  /** A disk that refuses the lines only loses history: they still reach the subscribers. */
  const record = Effect.fnUntraced(function* (
    unitId: string,
    state: UnitState,
    run: Run,
    drafts: ReadonlyArray<Ring.LineDraft>,
  ) {
    const { lines, failure } = yield* ring.append(unitId, drafts);
    run.newest = Math.max(run.newest, lines.at(-1)?.seq ?? 0);
    yield* PubSub.publishAll(state.lines, lines);
    if (failure !== undefined) {
      const { operation, detail } = failure;
      yield* Effect.logWarning("console lines not persisted", { unitId, operation, detail });
    }
    return lines;
  });

  const end = (unitId: string, run: Run) =>
    Effect.suspend(() => {
      if (run.state === "ended") return Effect.void;
      run.state = "ended";
      return PubSub.publish(runChanges, linesOf(unitId, run));
    });

  const pump = (unitId: string, state: UnitState, run: Run) => {
    const framers = { stdout: Lines.framer(), stderr: Lines.framer() };
    const emit = (stream: OutputChunk["stream"], texts: ReadonlyArray<string>) =>
      texts.length === 0
        ? Effect.void
        : record(
            unitId,
            state,
            run,
            Arr.map(texts, (text) => ({ stream, text: run.maskText(text) })),
          );
    const flush = Effect.suspend(() => {
      run.state = "flushing";
      return Effect.andThen(
        emit("stdout", framers.stdout.flush()),
        emit("stderr", framers.stderr.flush()),
      );
    });
    return run.session.output.pipe(
      Loops.each(({ stream, chunk }) => emit(stream, framers[stream].push(chunk))),
      Effect.catch(({ message }) =>
        Effect.logWarning("console attach lost", { unitId, detail: message }),
      ),
      Effect.ensuring(
        flush.pipe(
          Effect.andThen(end(unitId, run)),
          Effect.andThen(Background.forkIn(layerScope)(Scope.close(run.scope, Exit.void))),
        ),
      ),
    );
  };

  const close = Effect.fnUntraced(function* (unitId: string) {
    const run = units.get(unitId)?.runs.at(-1);
    if (run !== undefined) yield* Scope.close(run.scope, Exit.void);
  });

  const open = Effect.fnUntraced(function* (
    unitId: string,
    { containerId, generation }: ActiveRun,
    scope: Scope.Closeable,
  ) {
    const state = yield* stateOf(unitId);
    const session = yield* Scope.provide(engine.attach(containerId), scope);
    const maskText = yield* engine.maskText(containerId);
    const lastSeq = yield* ring.lastSeq(unitId);
    const known = state.runs.find((run) => isSame(run, { containerId, generation }));
    const run: Run = {
      containerId,
      generation,
      scope,
      session,
      maskText,
      firstSeq: known?.firstSeq ?? lastSeq + 1,
      newest: known?.newest ?? lastSeq,
      state: "reading",
    };
    // The scope waits for the pump before it ends a run whose pump never started.
    yield* Scope.addFinalizer(scope, end(unitId, run));
    const others = Arr.filter(state.runs, (each) => each !== known);
    state.runs = Arr.takeRight([...others, run], KEPT_RUNS);
    yield* Background.forkIn(scope)(pump(unitId, state, run));
    yield* PubSub.publish(runChanges, linesOf(unitId, run));
  });

  /** Does nothing for the run it already reads. Closes any other first. */
  const attach = (unitId: string, containerId: ContainerId, generation: number) =>
    attaching.withKey(
      unitId,
      Effect.gen(function* () {
        const run = { containerId, generation };
        const state = yield* stateOf(unitId);
        const current = readingRun(state);
        if (current !== undefined && isSame(current, run)) return;
        yield* close(unitId);
        const scope = yield* Scope.fork(layerScope);
        yield* open(unitId, run, scope).pipe(
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
      }),
    );

  /** Ends the unit's attach. Its subscribers stay. */
  const detach = (unitId: string) => attaching.withKey(unitId, close(unitId));

  const active = (unitId: string) =>
    Effect.sync((): Option.Option<ActiveRun> => {
      const state = units.get(unitId);
      const run = state === undefined ? undefined : readingRun(state);
      if (run === undefined) return Option.none();
      return Option.some({ containerId: run.containerId, generation: run.generation });
    });

  /** Whether the unit has an attach that takes commands, waiting up to `timeoutMs` for one. */
  const awaitAttached = Effect.fnUntraced(function* (unitId: string, timeoutMs: number) {
    const changes = yield* PubSub.subscribe(runChanges);
    const isAttached = Effect.map(active(unitId), Option.isSome);
    if (yield* isAttached) return true;
    const waited = yield* Effect.andThen(PubSub.take(changes), isAttached).pipe(
      Loops.repeat({ until: (attached: boolean) => attached }),
      Effect.timeoutOption(timeoutMs),
    );
    return Option.isSome(waited);
  }, Effect.scoped);

  /**
   * Writes the line to the server's stdin, and returns the `seq` of its echo.
   *
   * `onSend` runs once it is the line's turn, and its failure keeps the line from the server: a
   * sender may lose the right while queued. It holds up every line after, so it must not wait on
   * more than a read. What it answers gets the line as the console shows it, just before the write,
   * whatever then becomes of it.
   */
  const write = <E = never>(
    unitId: string,
    line: string,
    onSend: Effect.Effect<(echo: MaskedText) => Effect.Effect<void>, E> = Effect.succeed(
      () => Effect.void,
    ),
    expected?: ActiveRun,
  ) =>
    writing.withKey(
      unitId,
      Effect.gen(function* () {
        const text = line.endsWith("\n") ? line.slice(0, -1) : line;
        const bytes = encoder.encode(`${text}\n`);
        if (bytes.length > Console.MAX_COMMAND_BYTES) return yield* ConsoleCommandTooLong.make();
        const state = yield* stateOf(unitId);
        if (readingRun(state) === undefined) return yield* ConsoleNotAttached.make({ unitId });
        const sent = yield* onSend;
        // Read after `onSend`: the server may restart while it is weighed.
        const run = readingRun(state);
        if (run === undefined || !isSame(run, expected ?? run)) {
          return yield* ConsoleNotAttached.make({ unitId });
        }
        const shown = run.maskText(text);
        const [echo] = yield* record(unitId, state, run, [{ stream: "stdin", text: shown }]);
        yield* sent(shown);
        const failed = (detail: string) => ConsoleWriteFailed.make({ unitId, detail });
        yield* run.session.write(bytes).pipe(
          Effect.mapError(({ message }) => failed(message)),
          Effect.timeoutOrElse({
            duration: WRITE_TIMEOUT,
            orElse: () =>
              failed(`the server did not read its stdin within ${Duration.format(WRITE_TIMEOUT)}`),
          }),
        );
        return echo?.seq ?? 0;
      }),
    );

  /** Lines after `afterSeq`, or none but the newest `seq` without it. */
  const readAfter = Effect.fnUntraced(function* (
    unitId: string,
    afterSeq?: number,
    limit?: number,
  ) {
    const after = afterSeq ?? (yield* ring.lastSeq(unitId));
    return yield* ring.readAfter(unitId, after, limit);
  });

  /**
   * The lines from now on, while the scope is open. A slow reader loses the oldest it has not read:
   * it sees a gap in `seq`, and finds them in the ring.
   */
  const subscribe = Effect.fnUntraced(function* (unitId: string) {
    const { lines } = yield* stateOf(unitId);
    const live = yield* PubSub.subscribe(lines);
    return Stream.fromSubscription(live);
  });

  const findLine = Effect.fnUntraced(function* (
    unitId: string,
    matches: (line: Ring.ConsoleLine) => boolean,
    afterSeq: number | undefined,
  ) {
    const { lines } = yield* stateOf(unitId);
    const live = yield* PubSub.subscribe(lines);
    let seen = yield* ring.lastSeq(unitId);
    const start = afterSeq ?? seen;
    let found = yield* ring.firstMatching(unitId, start + 1, matches);
    while (found === undefined) {
      const line = yield* PubSub.take(live);
      // The ring has what a burst pushed out of the live lines.
      if (line.seq > seen + 1) found = yield* ring.firstMatching(unitId, seen + 1, matches);
      if (found === undefined && line.seq > start && matches(line)) found = line;
      seen = Math.max(seen, line.seq);
    }
    return found;
  }, Effect.scoped);

  /** The first line of output with `text`, among those after `afterSeq` or from now on. */
  const waitForLine = Effect.fn("ConsoleBroker.waitForLine")(function* (
    unitId: string,
    text: string,
    options: { readonly timeoutMs: number; readonly afterSeq?: number | undefined },
  ) {
    const { timeoutMs, afterSeq } = options;
    const matches = (line: Ring.ConsoleLine) => line.stream !== "stdin" && line.text.includes(text);
    const found = yield* Effect.timeoutOption(findLine(unitId, matches, afterSeq), timeoutMs);
    if (Option.isSome(found)) return found.value;
    return yield* ConsoleWaitTimeout.make({ unitId, text, timeoutMs });
  });

  /** From memory, so also inside a write transaction. */
  const runLines = (unitId: string, containerId: string, generation: number) => {
    const run = units.get(unitId)?.runs.find((each) => isSame(each, { containerId, generation }));
    return run === undefined ? undefined : linesOf(unitId, run);
  };

  return {
    attach: TxScope.fenced("ConsoleBroker.attach", attach),
    detach: TxScope.fenced("ConsoleBroker.detach", detach),
    active,
    awaitAttached: TxScope.fenced("ConsoleBroker.awaitAttached", awaitAttached),
    write: TxScope.fenced("ConsoleBroker.write", write),
    waitForLine: TxScope.fenced("ConsoleBroker.waitForLine", waitForLine),
    readAfter: TxScope.fenced("ConsoleBroker.readAfter", readAfter),
    readRange: TxScope.fenced("ConsoleBroker.readRange", ring.readRange),
    lastMatching: TxScope.fenced("ConsoleBroker.lastMatching", ring.lastMatching),
    oldestKept: TxScope.fenced("ConsoleBroker.oldestKept", ring.oldestKept),
    lastSeq: ring.lastSeq,
    runLines,
    /** Each run when its attach opens, and again once its last line is known. */
    runLinesChanges: Effect.map(PubSub.subscribe(runChanges), Stream.fromSubscription),
    subscribe,
    sweepRings: TxScope.fenced("ConsoleBroker.sweepRings", ring.sweep),
  };
});

export class ConsoleBroker extends Context.Service<ConsoleBroker>()(
  "alloco/console/ConsoleBroker",
  { make },
) {}

export const layer = (options: Options) =>
  Layer.effect(ConsoleBroker, make(options)).pipe(Layer.provide(BunFileSystem.layer));
