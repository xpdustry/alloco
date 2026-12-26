import { FileMode } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Fifo from "../../host/Fifo.ts";
import type * as Native from "../../host/Native.ts";
import { EngineError, type EngineFailure, EngineOffline } from "../EngineErrors.ts";
import type { AttachSession, OutputChunk } from "../EngineTypes.ts";
import * as Masking from "../Masking.ts";
import type * as Logs from "./Logs.ts";

const PRIVATE_DIR = FileMode.dirOf({ owner: { r: true, w: true, x: true } });
/** Chunks an attached session may fall behind a streamed container before it waits for them. */
const STREAMED_CHUNKS = 16;
/** Chunks an attached session may fall behind a logged container before it loses the oldest. */
const LOGGED_CHUNKS = 1024;
const ADOPTION_GRACE = "10 seconds";
const DRAIN_TIMEOUT = "5 seconds";

interface Paths {
  readonly stdin: string;
  readonly stdout: string;
  readonly stderr: string;
}

export interface Settings {
  readonly console: boolean;
  readonly output: "logged" | "streamed";
}

const chunksOf = (
  operation: string,
  mask: Masking.Mask,
  readers: Readonly<Record<OutputChunk["stream"], Fifo.Reader>>,
) => {
  const maskers = { stdout: mask.masker(), stderr: mask.masker() };
  const tagged = (stream: OutputChunk["stream"]) =>
    Masking.through(readers[stream].bytes, maskers[stream]).pipe(
      Stream.map((chunk): OutputChunk => ({ stream, chunk })),
      Stream.mapError(({ message }) => EngineError.make({ operation, detail: message })),
    );
  return {
    output: Stream.merge(tagged("stdout"), tagged("stderr")),
    /** What a masker still holds when reading stops early. */
    rest: () =>
      (["stdout", "stderr"] as const)
        .map((stream): OutputChunk => ({ stream, chunk: maskers[stream].flush() }))
        .filter(({ chunk }) => chunk.length > 0),
  };
};

interface Stdin {
  readonly scope: Scope.Closeable;
  readonly write: Fifo.Writer["write"];
}

interface Run {
  readonly scope: Scope.Closeable;
  readonly output: ReturnType<typeof chunksOf>["output"];
  readonly rest: ReturnType<typeof chunksOf>["rest"];
  readonly stdin: Stdin | null;
  readonly attached: Deferred.Deferred<void>;
  readonly drained: Deferred.Deferred<void>;
}

interface Listener {
  readonly queue: Queue.Queue<OutputChunk, EngineError | Cause.Done>;
  /** `null` until the run it waits for starts. */
  run: Run | null;
}

interface Console {
  readonly listeners: Set<Listener>;
  run: Run | null;
}

/**
 * The FIFOs a container's process talks through. `owner` reads them for as long as the process
 * runs, whether or not anybody is attached: a full pipe would stop it.
 */
export const make = (dependencies: {
  readonly libc: Native.ContainerLibc;
  readonly fs: FileSystem.FileSystem;
  readonly dir: string;
  readonly logs: ReturnType<typeof Logs.make>;
  readonly maskOf: (operation: string, id: string) => Effect.Effect<Masking.Mask, EngineFailure>;
  readonly owner: Scope.Scope;
}) => {
  const { libc, fs, dir, logs, maskOf, owner } = dependencies;
  const consoles = new Map<string, Console>();

  const failed = (operation: string) => (error: { readonly message: string }) =>
    EngineError.make({ operation, detail: error.message });

  const pathsOf = (id: string): Paths => ({
    stdin: `${dir}/${id}/stdin`,
    stdout: `${dir}/${id}/stdout`,
    stderr: `${dir}/${id}/stderr`,
  });

  const consoleOf = (id: string) => {
    const known = consoles.get(id);
    if (known !== undefined) return known;
    const made: Console = { listeners: new Set(), run: null };
    consoles.set(id, made);
    return made;
  };

  /** Empty FIFOs, so that a run never reads what an earlier one left. */
  const renew = Effect.fnUntraced(function* (id: string) {
    const { stdin, stdout, stderr } = pathsOf(id);
    yield* fs.remove(`${dir}/${id}`, { recursive: true, force: true });
    yield* fs.makeDirectory(`${dir}/${id}`, { recursive: true, mode: PRIVATE_DIR });
    yield* Effect.forEach([stdin, stdout, stderr], (path) => Fifo.make(libc, path), {
      concurrency: 1,
      discard: true,
    });
  });

  const readers = (operation: string, { stdout, stderr }: Pick<Paths, "stdout" | "stderr">) =>
    Effect.mapError(
      Effect.all(
        { stdout: Fifo.reader(libc, stdout), stderr: Fifo.reader(libc, stderr) },
        { concurrency: 1 },
      ),
      failed(operation),
    );

  const open = Effect.fnUntraced(function* (operation: string, id: string, settings: Settings) {
    const mask = yield* maskOf(operation, id);
    const scope = yield* Scope.fork(owner);
    const paths = pathsOf(id);
    const opening = Effect.gen(function* () {
      const opened = yield* readers(operation, paths);
      const input = yield* Scope.fork(scope);
      const stdin = settings.console
        ? yield* Fifo.writer(libc, paths.stdin).pipe(
            Scope.provide(input),
            Effect.mapError(failed(operation)),
          )
        : null;
      return {
        scope,
        ...chunksOf(operation, mask, opened),
        stdin: stdin === null ? null : { scope: input, write: stdin.write },
        attached: yield* Deferred.make<void>(),
        drained: yield* Deferred.make<void>(),
      } satisfies Run;
    });
    return yield* opening.pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
  });

  const listenersOf = (console: Console, run: Run | null) =>
    [...console.listeners].filter((listener) => listener.run === run);

  const pump = Effect.fnUntraced(function* (
    id: string,
    console: Console,
    run: Run,
    { output }: Settings,
  ) {
    const deliver = (chunk: OutputChunk) =>
      Effect.forEach(listenersOf(console, run), ({ queue }) => Queue.offer(queue, chunk), {
        concurrency: 1,
        discard: true,
      });
    const keep = (chunk: OutputChunk) =>
      output === "logged" ? Effect.andThen(logs.append(id, chunk), deliver(chunk)) : deliver(chunk);
    const read = Loops.each(run.output, keep);
    yield* read.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("a container's output cannot be read", { id, error }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (output === "logged") {
            yield* Effect.forEach(run.rest(), (chunk) => logs.append(id, chunk), {
              concurrency: 1,
              discard: true,
            });
            yield* logs.finish(id);
          }
          yield* Effect.forEach(
            listenersOf(console, run),
            ({ queue }) =>
              Exit.isFailure(exit) ? Queue.failCause(queue, exit.cause) : Queue.end(queue),
            { concurrency: 1, discard: true },
          );
          if (console.run === run) console.run = null;
          yield* Deferred.succeed(run.drained, undefined);
          yield* Scope.close(run.scope, Exit.void);
        }),
      ),
      Effect.ignore,
    );
  });

  /** Waits a moment for the last output of a process that ended. */
  const settled = (id: string) =>
    Effect.suspend(() => {
      const run = consoles.get(id)?.run ?? null;
      return run === null
        ? Effect.void
        : Deferred.succeed(run.attached, undefined).pipe(
            Effect.andThen(Effect.timeoutOption(Deferred.await(run.drained), DRAIN_TIMEOUT)),
            Effect.asVoid,
          );
    });

  /** Ends the run of a process that ended, even if a session stopped reading or a pipe stays open. */
  const release = Effect.fnUntraced(function* (id: string) {
    yield* settled(id);
    const console = consoles.get(id);
    const run = console?.run ?? null;
    if (console === undefined || run === null) return;
    const unread = EngineError.make({
      operation: "attach",
      detail: `Container ${id} ended before its output was read.`,
    });
    yield* Effect.forEach(
      listenersOf(console, run),
      ({ queue }) => Effect.andThen(Queue.fail(queue, unread), Queue.shutdown(queue)),
      { concurrency: 1, discard: true },
    );
    yield* Scope.close(run.scope, Exit.void);
    yield* Deferred.await(run.drained);
  });

  const begin = Effect.fnUntraced(function* (
    id: string,
    console: Console,
    run: Run,
    settings: Settings,
  ) {
    if (settings.output === "logged") yield* logs.begin(id);
    for (const listener of listenersOf(console, null)) {
      listener.run = run;
      yield* Deferred.succeed(run.attached, undefined);
    }
    console.run = run;
  });

  /**
   * Runs `create`, which starts the process that opens the other ends. The shim opens an output
   * for writing before it answers, and that waits for a reader.
   */
  const starting = Effect.fnUntraced(function* <A, E, R>(
    id: string,
    settings: Settings,
    create: (paths: Paths) => Effect.Effect<A, E, R>,
  ) {
    const operation = "start container";
    yield* release(id);
    yield* Effect.mapError(renew(id), failed(operation));
    const run = yield* open(operation, id, settings);
    const made = yield* create(pathsOf(id)).pipe(
      Effect.onError(() => Scope.close(run.scope, Exit.void)),
    );
    const console = consoleOf(id);
    yield* begin(id, console, run, settings);
    yield* Background.forkIn(owner)(pump(id, console, run, settings));
    return made;
  });

  /**
   * Reads on where an earlier alloco stopped. What the process wrote meanwhile waits in the pipes.
   * Only an attached session keeps streamed output, so it gets a moment to attach first.
   */
  const adopt = Effect.fnUntraced(function* (id: string, settings: Settings) {
    const console = consoleOf(id);
    if (console.run !== null) return;
    const run = yield* open("adopt container", id, settings);
    yield* begin(id, console, run, settings);
    const pumped = pump(id, console, run, settings);
    const listened = Effect.timeoutOption(Deferred.await(run.attached), ADOPTION_GRACE);
    yield* Background.forkIn(owner)(
      settings.output === "streamed" ? Effect.andThen(listened, pumped) : pumped,
    );
  });

  /**
   * Opens a container's streams, before it starts or while it runs. `isLive` tells which: a
   * session opened early reads the next run from its first byte.
   */
  const attach = Effect.fnUntraced(function* (
    id: string,
    options: Settings & { readonly isLive: boolean },
  ) {
    const operation = "attach";
    if (options.isLive) yield* adopt(id, options);
    const console = consoleOf(id);
    const queue = yield* Effect.acquireRelease(
      options.output === "streamed"
        ? Queue.bounded<OutputChunk, EngineError | Cause.Done>(STREAMED_CHUNKS)
        : Queue.sliding<OutputChunk, EngineError | Cause.Done>(LOGGED_CHUNKS),
      Queue.shutdown,
    );
    const listener: Listener = { queue, run: options.isLive ? console.run : null };
    yield* Effect.acquireRelease(
      Effect.sync(() => console.listeners.add(listener)),
      () => Effect.sync(() => console.listeners.delete(listener)),
    );
    if (listener.run !== null) yield* Deferred.succeed(listener.run.attached, undefined);
    const offline = (cause: unknown) => EngineOffline.make({ operation, cause });
    return {
      output: Stream.fromQueue(queue),
      write: (bytes) =>
        Effect.suspend(() => {
          if (!options.console) return Effect.void;
          const stdin = listener.run?.stdin;
          return stdin === undefined || stdin === null
            ? Effect.fail(offline(`Container ${id} is not running.`))
            : Effect.mapError(stdin.write(bytes), offline);
        }),
    } satisfies AttachSession;
  });

  const remove = Effect.fnUntraced(function* (id: string) {
    yield* release(id);
    const console = consoles.get(id);
    consoles.delete(id);
    yield* Effect.forEach(console?.listeners ?? [], ({ queue }) => Queue.end(queue), {
      concurrency: 1,
      discard: true,
    });
    yield* Effect.mapError(
      fs.remove(`${dir}/${id}`, { recursive: true, force: true }),
      failed("remove container"),
    );
  });

  const command = Effect.fnUntraced(function* (operation: string, id: string, execId: string) {
    const mask = yield* maskOf(operation, id);
    const paths = {
      stdout: `${dir}/${id}/${execId}.stdout`,
      stderr: `${dir}/${id}/${execId}.stderr`,
    };
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(`${dir}/${id}`, { recursive: true, mode: PRIVATE_DIR });
      yield* Effect.forEach(
        [paths.stdout, paths.stderr],
        (path) =>
          Effect.acquireRelease(Fifo.make(libc, path), () =>
            Effect.ignore(fs.remove(path, { force: true })),
          ),
        { concurrency: 1, discard: true },
      );
    }).pipe(Effect.mapError(failed(operation)));
    const opened = yield* readers(operation, paths);
    const { output } = chunksOf(operation, mask, opened);
    return { paths, output };
  });

  return { attach, adopt, starting, settled, remove, command };
};
