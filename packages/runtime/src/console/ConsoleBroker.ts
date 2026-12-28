/** Manages one engine attach per `(containerId, generation)`, persisting numbered lines to the unit's disk ring and fanning them out to live subscribers. */
import { Console } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import * as TxScope from "@alloco/core/locks/TxScope.ts";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { Engine } from "#engine/Engine.ts";
import type { EngineFailure } from "#engine/EngineErrors.ts";
import type { AttachSession, ContainerId, OutputChunk } from "#engine/EngineTypes.ts";
import type { MaskedText } from "#engine/Masking.ts";

import {
  ConsoleCommandTooLong,
  ConsoleNotAttached,
  type ConsoleRingError,
  ConsoleWaitTimeout,
  ConsoleWriteFailed,
} from "./ConsoleErrors.ts";
import * as Lines from "./ConsoleLines.ts";
import * as Ring from "./ConsoleRingBuffer.ts";
import * as Span from "./ConsoleSpan.ts";

export interface ActiveRun {
  readonly containerId: ContainerId;
  readonly generation: number;
}

interface WaitOptions {
  readonly timeoutMs: number;
  /** Also scan ring lines after this `seq`; omit to match only future lines. */
  readonly afterSeq?: number | undefined;
}

type WaitFailure = ConsoleWaitTimeout | ConsoleRingError;

/** Inclusive `seq` range of console lines captured for a single container run. */
export interface RunLines {
  readonly unitId: string;
  readonly containerId: ContainerId;
  readonly generation: number;
  readonly firstSeq: number;
  /** Equals `firstSeq - 1` if the run produced no output, or `null` while an attach is active. */
  readonly lastSeq: number | null;
}

interface Shape {
  /** Attaches to `(containerId, generation)`. Idempotent while active; closes any previous run's attach first. */
  readonly attach: (
    unitId: string,
    containerId: ContainerId,
    generation: number,
  ) => Effect.Effect<void, EngineFailure>;
  /** Closes the unit's active attach without dropping live subscribers. */
  readonly detach: (unitId: string) => Effect.Effect<void>;
  readonly active: (unitId: string) => Effect.Effect<Option.Option<ActiveRun>>;
  /** Waits up to `timeoutMs` for an active attach that accepts stdin. */
  readonly awaitAttached: (unitId: string, timeoutMs: number) => Effect.Effect<boolean>;
  readonly subscribers: (unitId: string) => Effect.Effect<number>;
  /**
   * Appends a trailing newline if absent, records the stdin echo, writes to the container, and
   * returns its `seq`. `onSend` is weighed once the line's turn at stdin comes, against the run
   * attached then: its failure keeps the line from stdin, as a sender may lose the right while
   * queued. It holds up every line after, so it must not wait on more than a read. What it answers
   * gets the line as the console shows it, and runs just before the write, whatever then becomes of it, and not for a caller gone before
   * that: their line never reaches the server. It must not wait.
   */
  readonly write: <E = never>(
    unitId: string,
    line: string,
    onSend?: Effect.Effect<(echo: MaskedText) => Effect.Effect<void>, E>,
    expected?: ActiveRun,
  ) => Effect.Effect<number, ConsoleNotAttached | ConsoleWriteFailed | ConsoleCommandTooLong | E>;
  /** Resolves with the first stdout/stderr line containing `text`, scanning ring history after `afterSeq` before watching live output. */
  readonly waitForLine: (
    unitId: string,
    text: string,
    options: WaitOptions,
  ) => Effect.Effect<Ring.ConsoleLine, WaitFailure>;
  readonly readAfter: (
    unitId: string,
    afterSeq?: number,
    limit?: number,
  ) => Effect.Effect<Ring.Page, ConsoleRingError>;
  readonly readRange: Ring.Ring["readRange"];
  readonly lastMatching: Ring.Ring["lastMatching"];
  /** Newest `seq` assigned, from memory: no segment is read. */
  readonly lastSeq: Ring.Ring["lastSeq"];
  /** Reads in-memory line bounds for a run attached by this process. Safe inside a write transaction. */
  readonly runLines: (
    unitId: string,
    containerId: string,
    generation: number,
  ) => RunLines | undefined;
  /** Emits `RunLines` when an attach opens (`lastSeq: null`) and again once its stream drains; memory updates before publication. */
  readonly runLinesChanges: Effect.Effect<Stream.Stream<RunLines>, never, Scope.Scope>;
  /** Streams live console lines while the scope is open. Slow subscribers drop the oldest buffered lines; callers detect gaps via `seq` and backfill from the ring. */
  readonly subscribe: (
    unitId: string,
  ) => Effect.Effect<Stream.Stream<Ring.ConsoleLine>, never, Scope.Scope>;
  readonly sweepRings: Ring.Ring["sweep"];
}

export class ConsoleBroker extends Context.Service<ConsoleBroker, Shape>()(
  "alloco/console/ConsoleBroker",
) {}

export interface Options extends Omit<Ring.RingOptions, "dir"> {
  readonly consoleDir: string;
  readonly fanOutCapacity?: number;
}

const DEFAULT_FAN_OUT = 1024;
const WRITE_TIMEOUT = Duration.seconds(10);
const OUTPUT_STREAMS = new Set<Ring.LineStream>(["stdout", "stderr"]);

interface RunSpan {
  readonly containerId: ContainerId;
  readonly generation: number;
  readonly firstSeq: number;
  last: number;
  phase: Span.Phase;
}

// Recent in-memory spans bridge the gap until SQLite persists run line bounds.
const KEPT_SPANS = 8;

interface Run extends ActiveRun {
  readonly scope: Scope.Closeable;
  readonly session: AttachSession;
  readonly maskText: (text: string) => MaskedText;
  readonly span: RunSpan;
}

interface UnitState {
  run: Run | undefined;
  readonly lines: PubSub.PubSub<Ring.ConsoleLine>;
  /** Serializes attach, detach, and release; never held across stdin writes. */
  readonly lock: Lease.Mutex<typeof LockOrder.Locks.consoleAttach>;
  /** Serializes stdin writes so commands reach the container in echo `seq` order. */
  readonly stdin: Lease.Mutex<typeof LockOrder.Locks.consoleStdin>;
  subscribers: number;
}

const encoder = new TextEncoder();

const make = Effect.fn("ConsoleBroker.make")(function* (options: Options) {
  const engine = yield* Engine;
  const ring = yield* Ring.make({ ...options, dir: options.consoleDir });
  const layerScope = yield* Effect.scope;
  const units = new Map<string, UnitState>();
  const attached = yield* PubSub.unbounded<string>();
  const spans = new Map<string, Array<RunSpan>>();
  const spanChanges = yield* PubSub.unbounded<RunLines>();
  const capacity = options.fanOutCapacity ?? DEFAULT_FAN_OUT;

  const stateOf = Effect.fnUntraced(function* (unitId: string) {
    const known = units.get(unitId);
    if (known !== undefined) return known;
    const state: UnitState = {
      run: undefined,
      lines: yield* PubSub.sliding<Ring.ConsoleLine>(capacity),
      lock: yield* Lease.mutex(LockOrder.Locks.consoleAttach, unitId),
      stdin: yield* Lease.mutex(LockOrder.Locks.consoleStdin, unitId),
      subscribers: 0,
    };
    const raced = units.get(unitId);
    if (raced !== undefined) return raced;
    units.set(unitId, state);
    return state;
  });

  const forgetIfIdle = (unitId: string, state: UnitState) =>
    Effect.sync(() => {
      if (state.run === undefined && state.subscribers === 0 && units.get(unitId) === state) {
        units.delete(unitId);
      }
    });

  // Retry if `state` was evicted while waiting for its mutex.
  const locked = <A, E, R>(
    unitId: string,
    use: (state: UnitState) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.flatMap(stateOf(unitId), (state) =>
      state.lock
        .use(
          Effect.suspend(() =>
            units.get(unitId) === state ? Effect.asSome(use(state)) : Effect.succeedNone,
          ),
        )
        .pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => locked(unitId, use),
              onSome: Effect.succeed,
            }),
          ),
        ),
    );

  const listen = (unitId: string) =>
    Effect.flatMap(stateOf(unitId), (state) =>
      Effect.acquireRelease(
        Effect.andThen(
          Effect.sync(() => {
            state.subscribers += 1;
          }),
          PubSub.subscribe(state.lines),
        ),
        () =>
          Effect.andThen(
            Effect.sync(() => {
              state.subscribers -= 1;
            }),
            state.lock.use(() => forgetIfIdle(unitId, state)),
          ),
      ),
    );

  const spanOf = (unitId: string, containerId: string, generation: number) =>
    spans
      .get(unitId)
      ?.find((span) => span.containerId === containerId && span.generation === generation);

  const linesOf = (unitId: string, span: RunSpan): RunLines => ({
    unitId,
    containerId: span.containerId,
    generation: span.generation,
    firstSeq: span.firstSeq,
    lastSeq: span.phase === "drained" ? span.last : null,
  });

  const prepareSpan = Effect.fnUntraced(function* (
    unitId: string,
    containerId: ContainerId,
    generation: number,
  ) {
    const known = spanOf(unitId, containerId, generation);
    if (known !== undefined) return known;
    const firstSeq = (yield* ring.lastSeq(unitId)) + 1;
    const span: RunSpan = {
      containerId,
      generation,
      firstSeq,
      last: firstSeq - 1,
      phase: "drained",
    };
    spans.set(unitId, [...(spans.get(unitId) ?? []), span].slice(-KEPT_SPANS));
    return span;
  });

  const record = Effect.fnUntraced(function* (
    unitId: string,
    state: UnitState,
    run: Run,
    drafts: ReadonlyArray<Ring.LineDraft>,
  ) {
    const { lines, failure } = yield* ring.append(unitId, drafts);
    const newest = lines.at(-1)?.seq;
    if (newest !== undefined) run.span.last = Math.max(run.span.last, newest);
    yield* PubSub.publishAll(state.lines, lines);
    if (failure !== undefined) {
      yield* Effect.logWarning("console lines not persisted", {
        unitId,
        operation: failure.operation,
        detail: failure.detail,
      });
    }
    return lines;
  });

  const drain = (unitId: string, run: Run) =>
    Effect.suspend(() => {
      const next = Span.after(run.span.phase, "Drain");
      if (run.span.phase === next) return Effect.void;
      run.span.phase = next;
      return PubSub.publish(spanChanges, linesOf(unitId, run.span));
    });

  // Disk persistence errors only lose history; live lines still fan out to subscribers.
  const pump = (unitId: string, state: UnitState, run: Run) => {
    const framers = { stdout: Lines.framer(), stderr: Lines.framer() };
    const emit = (stream: OutputChunk["stream"], texts: ReadonlyArray<string>) =>
      texts.length === 0
        ? Effect.void
        : Effect.asVoid(
            record(
              unitId,
              state,
              run,
              texts.map((text) => ({ stream, text: run.maskText(text) })),
            ),
          );
    const flush = Effect.suspend(() => {
      run.span.phase = Span.after(run.span.phase, "Close");
      return Effect.andThen(
        emit("stdout", framers.stdout.flush()),
        emit("stderr", framers.stderr.flush()),
      );
    });
    return run.session.output.pipe(
      Loops.each((output) => emit(output.stream, framers[output.stream].push(output.chunk))),
      Effect.catchTags({
        EngineOffline: (error) =>
          Effect.logWarning("console attach lost", { unitId, operation: error.operation }),
        EngineError: (error) =>
          Effect.logWarning("console attach failed", { unitId, detail: error.detail }),
      }),
      Effect.ensuring(
        flush.pipe(
          Effect.andThen(drain(unitId, run)),
          Effect.andThen(Background.forkIn(layerScope)(release(unitId, state, run))),
        ),
      ),
    );
  };

  const closeRun = (state: UnitState) =>
    Effect.suspend(() => {
      const run = state.run;
      state.run = undefined;
      return run === undefined ? Effect.void : Scope.close(run.scope, Exit.void);
    });

  const release = (unitId: string, state: UnitState, run: Run) =>
    state.lock.use(() =>
      Effect.suspend(() =>
        state.run === run
          ? Effect.andThen(closeRun(state), forgetIfIdle(unitId, state))
          : Effect.void,
      ),
    );

  const open = (unitId: string, state: UnitState, containerId: ContainerId, generation: number) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(layerScope);
        const prepare = Effect.gen(function* () {
          const session = yield* Scope.provide(engine.attach(containerId), scope);
          const maskText = yield* engine.maskText(containerId);
          const span = yield* prepareSpan(unitId, containerId, generation);
          return { containerId, generation, scope, session, maskText, span };
        });
        const run = yield* restore(prepare).pipe(
          Effect.onError(() => Scope.close(scope, Exit.void)),
        );
        run.span.phase = Span.after(run.span.phase, "Open");
        // Scope close waits for the pump before the fallback drain (LIFO).
        yield* Scope.addFinalizer(scope, drain(unitId, run));
        yield* PubSub.publish(spanChanges, linesOf(unitId, run.span));
        yield* Background.forkIn(scope)(pump(unitId, state, run));
        state.run = run;
        yield* PubSub.publish(attached, unitId);
      }),
    );

  const attach: Shape["attach"] = (unitId, containerId, generation) =>
    locked(unitId, (state) =>
      Effect.gen(function* () {
        const current = state.run;
        const same = current?.containerId === containerId && current.generation === generation;
        if (same && current.span.phase === "reading") return;
        yield* closeRun(state);
        yield* open(unitId, state, containerId, generation);
      }),
    );

  const detach: Shape["detach"] = (unitId) =>
    Effect.suspend(() => {
      const state = units.get(unitId);
      return state === undefined
        ? Effect.void
        : state.lock.use(() => Effect.andThen(closeRun(state), forgetIfIdle(unitId, state)));
    });

  const active: Shape["active"] = (unitId) =>
    Effect.sync(() => {
      const run = units.get(unitId)?.run;
      return run === undefined || run.span.phase !== "reading"
        ? Option.none()
        : Option.some({ containerId: run.containerId, generation: run.generation });
    });

  const isAttached = (unitId: string) => Effect.map(active(unitId), (run) => Option.isSome(run));

  const awaitAttached: Shape["awaitAttached"] = (unitId, timeoutMs) =>
    Effect.scoped(
      Effect.gen(function* () {
        const next = yield* PubSub.subscribe(attached);
        if (yield* isAttached(unitId)) return true;
        const waited = yield* PubSub.take(next).pipe(
          Loops.repeat({ until: (id) => id === unitId }),
          Effect.andThen(isAttached(unitId)),
          Effect.timeoutOption(Duration.millis(timeoutMs)),
        );
        return Option.getOrElse(waited, () => false);
      }),
    );

  const subscribers: Shape["subscribers"] = (unitId) =>
    Effect.sync(() => units.get(unitId)?.subscribers ?? 0);

  // Reads `state.run` without taking `state.lock` so a blocked stdin write cannot stall attach or detach.
  const write: Shape["write"] = <E>(
    unitId: string,
    line: string,
    onSend: Effect.Effect<(echo: MaskedText) => Effect.Effect<void>, E> = Effect.succeed(
      () => Effect.void,
    ),
    expected?: ActiveRun,
  ) =>
    Effect.suspend(() => {
      const state = units.get(unitId);
      if (state === undefined) return Effect.fail(ConsoleNotAttached.make({ unitId }));
      return state.stdin.use(() =>
        Effect.gen(function* () {
          const text = Str.endsWith("\n")(line) ? line.slice(0, -1) : line;
          const bytes = encoder.encode(`${text}\n`);
          if (bytes.length > Console.MAX_COMMAND_BYTES) return yield* ConsoleCommandTooLong.make();
          const sent = yield* onSend;
          // Read after `onSend`: the server may restart while it is weighed.
          const run = state.run;
          if (
            run === undefined ||
            run.span.phase !== "reading" ||
            (expected !== undefined &&
              (run.containerId !== expected.containerId || run.generation !== expected.generation))
          )
            return yield* ConsoleNotAttached.make({ unitId });
          const shown = run.maskText(text);
          const [echo] = yield* record(unitId, state, run, [{ stream: "stdin", text: shown }]);
          yield* sent(shown);
          yield* run.session.write(bytes).pipe(
            Effect.mapError((error) => ConsoleWriteFailed.make({ unitId, detail: error.message })),
            Effect.timeoutOrElse({
              duration: WRITE_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  ConsoleWriteFailed.make({
                    unitId,
                    detail: `the server did not read its stdin within ${Duration.format(WRITE_TIMEOUT)}`,
                  }),
                ),
            }),
          );
          return echo?.seq ?? 0;
        }),
      );
    });

  const readAfter: Shape["readAfter"] = (unitId, afterSeq, limit) =>
    Effect.flatMap(
      afterSeq === undefined ? ring.lastSeq(unitId) : Effect.succeed(afterSeq),
      (after) => ring.readAfter(unitId, after, limit),
    );

  const subscribe: Shape["subscribe"] = (unitId) =>
    Effect.map(listen(unitId), Stream.fromSubscription);

  const scanRing = Effect.fnUntraced(function* (
    unitId: string,
    matches: (line: string) => boolean,
    afterSeq: number,
  ) {
    let cursor = afterSeq;
    for (;;) {
      const page = yield* ring.readAfter(unitId, cursor, Ring.MAX_PAGE_LIMIT);
      for (const line of page.lines) {
        if (OUTPUT_STREAMS.has(line.stream) && matches(line.text)) {
          return Result.succeed(line);
        }
      }
      const last = page.lines.at(-1);
      if (last === undefined) return Result.fail(cursor);
      cursor = last.seq;
    }
  });

  // On a sliding-buffer `seq` gap, scan the disk ring for dropped lines before testing the current live line.
  const liveMatch = Effect.fnUntraced(function* (
    unitId: string,
    matches: (line: string) => boolean,
    subscription: PubSub.Subscription<Ring.ConsoleLine>,
    from: number,
  ) {
    let seen = from;
    for (;;) {
      const line = yield* PubSub.take(subscription);
      if (line.seq <= seen) continue;
      if (line.seq > seen + 1) {
        const missed = yield* scanRing(unitId, matches, seen);
        if (Result.isSuccess(missed)) return missed.success;
        seen = missed.failure;
        if (line.seq <= seen) continue;
      }
      seen = line.seq;
      if (OUTPUT_STREAMS.has(line.stream) && matches(line.text)) return line;
    }
  });

  const waitForLine: Shape["waitForLine"] = Effect.fn("ConsoleBroker.waitForLine")(
    function* (unitId, text, options) {
      const matches = Str.includes(text);
      const search = Effect.scoped(
        Effect.gen(function* () {
          const subscription = yield* listen(unitId);
          const start = options.afterSeq ?? (yield* ring.lastSeq(unitId));
          const history = yield* scanRing(unitId, matches, start);
          if (Result.isSuccess(history)) return history.success;
          return yield* liveMatch(unitId, matches, subscription, history.failure);
        }),
      );
      const found = yield* Effect.timeoutOption(search, Duration.millis(options.timeoutMs));
      if (Option.isSome(found)) return found.value;
      return yield* ConsoleWaitTimeout.make({
        unitId,
        text,
        timeoutMs: options.timeoutMs,
      });
    },
  );

  return ConsoleBroker.of({
    attach: TxScope.fenced("ConsoleBroker.attach", attach),
    detach: TxScope.fenced("ConsoleBroker.detach", detach),
    active,
    awaitAttached: TxScope.fenced("ConsoleBroker.awaitAttached", awaitAttached),
    subscribers,
    write: TxScope.fenced("ConsoleBroker.write", write),
    waitForLine: TxScope.fenced("ConsoleBroker.waitForLine", waitForLine),
    readAfter: TxScope.fenced("ConsoleBroker.readAfter", readAfter),
    readRange: TxScope.fenced("ConsoleBroker.readRange", ring.readRange),
    lastMatching: TxScope.fenced("ConsoleBroker.lastMatching", ring.lastMatching),
    lastSeq: ring.lastSeq,
    runLines: (unitId, containerId, generation) => {
      const span = spanOf(unitId, containerId, generation);
      return span === undefined ? undefined : linesOf(unitId, span);
    },
    runLinesChanges: Effect.map(PubSub.subscribe(spanChanges), Stream.fromSubscription),
    subscribe,
    sweepRings: TxScope.fenced("ConsoleBroker.sweepRings", ring.sweep),
  });
});

export const layer = (options: Options) =>
  Layer.effect(ConsoleBroker, make(options)).pipe(Layer.provide(BunFileSystem.layer));
