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
import { EngineError, type EngineFailure, EngineOffline, failedAs } from "../EngineErrors.ts";
import type { AttachSession, OutputChunk, RawChunk } from "../EngineTypes.ts";
import * as Masking from "../Masking.ts";
import { PRIVATE_DIR } from "./JsonFile.ts";
import type * as Logs from "./Logs.ts";

/** Chunks an attached session may fall behind a streamed container before it waits for them. */
const STREAMED_CHUNKS = 16;
/** Chunks an attached session may fall behind a logged container before it loses the oldest. */
const LOGGED_CHUNKS = 1024;
const ADOPTION_GRACE = "10 seconds";
const DRAIN_TIMEOUT = "5 seconds";

export interface Settings {
  readonly console: boolean;
  readonly output: "logged" | "streamed";
}

type Session = Queue.Queue<OutputChunk, EngineError | Cause.Done>;

/** One run of a container's process, which sessions can join before it starts. */
interface Run {
  readonly sessions: Set<Session>;
  readonly attached: Deferred.Deferred<void>;
  readonly drained: Deferred.Deferred<void>;
  /** `null` until the process starts. */
  pipes: {
    readonly scope: Scope.Closeable;
    readonly output: Stream.Stream<OutputChunk, EngineError>;
    readonly rest: () => ReadonlyArray<OutputChunk>;
    readonly write: Fifo.Writer["write"] | null;
  } | null;
}

const newRun = (): Run => ({
  sessions: new Set(),
  attached: Deferred.makeUnsafe(),
  drained: Deferred.makeUnsafe(),
  pipes: null,
});

const inOrder = { concurrency: 1, discard: true } as const;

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
  const consoles = new Map<string, { run: Run | null; next: Run }>();

  const consoleOf = (id: string) => {
    const known = consoles.get(id) ?? { run: null, next: newRun() };
    consoles.set(id, known);
    return known;
  };

  const pathsOf = (id: string) => ({
    stdin: `${dir}/${id}/stdin`,
    stdout: `${dir}/${id}/stdout`,
    stderr: `${dir}/${id}/stderr`,
  });
  const makeHome = (id: string) =>
    fs.makeDirectory(`${dir}/${id}`, { recursive: true, mode: PRIVATE_DIR });
  const removeHome = (id: string) => fs.remove(`${dir}/${id}`, { recursive: true, force: true });

  /** The masked output of a process that writes to these FIFOs. */
  const outputOf = Effect.fnUntraced(function* (
    operation: string,
    mask: Masking.Mask,
    paths: Readonly<Record<OutputChunk["stream"], string>>,
  ) {
    const tagged = (stream: OutputChunk["stream"]) =>
      Effect.map(Fifo.reader(libc, paths[stream]), ({ bytes }) =>
        bytes.pipe(
          Stream.map((chunk): RawChunk => ({ stream, chunk })),
          Stream.mapError(failedAs(operation)),
        ),
      );
    const stdout = yield* tagged("stdout");
    const stderr = yield* tagged("stderr");
    return Masking.masked(mask, Stream.merge(stdout, stderr));
  });

  const open = Effect.fnUntraced(function* (operation: string, id: string, settings: Settings) {
    const mask = yield* maskOf(operation, id);
    const scope = yield* Scope.fork(owner);
    const paths = pathsOf(id);
    return yield* Effect.gen(function* () {
      const read = yield* outputOf(operation, mask, paths);
      const stdin = settings.console ? yield* Fifo.writer(libc, paths.stdin) : null;
      return { scope, ...read, write: stdin === null ? null : stdin.write };
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
      Effect.mapError(failedAs(operation)),
    );
  });

  /** Hands the output of the run that now begins to its log and its sessions, until it ends. */
  const begin = Effect.fnUntraced(function* (
    id: string,
    pipes: NonNullable<Run["pipes"]>,
    { output }: Settings,
    isAdopted: boolean = false,
  ) {
    const isLogged = output === "logged";
    if (isLogged) yield* logs.begin(id);
    const console = consoleOf(id);
    const run = console.next;
    run.pipes = pipes;
    console.run = run;
    console.next = newRun();
    if (run.sessions.size > 0) yield* Deferred.succeed(run.attached, undefined);

    const keep = (chunk: OutputChunk) =>
      Effect.andThen(
        isLogged ? logs.append(id, chunk) : Effect.void,
        Effect.forEach(run.sessions, (session) => Queue.offer(session, chunk), inOrder),
      );
    const finish = Effect.fnUntraced(function* (exit: Exit.Exit<void, EngineError>) {
      if (isLogged) {
        yield* Effect.forEach(pipes.rest(), (chunk) => logs.append(id, chunk), inOrder);
        yield* logs.finish(id);
      }
      yield* Effect.forEach(
        run.sessions,
        (session) =>
          Exit.isFailure(exit) ? Queue.failCause(session, exit.cause) : Queue.end(session),
        inOrder,
      );
      if (console.run === run) console.run = null;
      yield* Deferred.succeed(run.drained, undefined);
      yield* Scope.close(pipes.scope, Exit.void);
    });
    const pump = Loops.each(pipes.output, keep).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("a container's output cannot be read", { id, error }),
      ),
      Effect.onExit(finish),
      Effect.ignore,
    );
    // Only an attached session keeps streamed output, so it gets a moment to attach again.
    const attached = Effect.timeoutOption(Deferred.await(run.attached), ADOPTION_GRACE);
    yield* Background.forkIn(owner)(isAdopted && !isLogged ? Effect.andThen(attached, pump) : pump);
  });

  /** Waits a moment for the last output of a process that ended. */
  const settled = Effect.fnUntraced(function* (id: string) {
    const run = consoles.get(id)?.run ?? null;
    if (run === null) return;
    yield* Deferred.succeed(run.attached, undefined);
    yield* Effect.timeoutOrElse(Deferred.await(run.drained), {
      duration: DRAIN_TIMEOUT,
      orElse: () =>
        EngineOffline.make({ operation: "drain container logs", cause: id, containerId: id }),
    });
  });

  /** Ends the run of a process that ended, even if a session stopped reading or a pipe stays open. */
  const release = Effect.fnUntraced(function* (id: string) {
    yield* Effect.ignore(settled(id));
    const run = consoles.get(id)?.run ?? null;
    if (run === null || run.pipes === null) return;
    const unread = EngineError.make({
      operation: "attach",
      detail: `Container ${id} ended before its output was read.`,
    });
    yield* Effect.forEach(
      run.sessions,
      (session) => Effect.andThen(Queue.fail(session, unread), Queue.shutdown(session)),
      inOrder,
    );
    yield* Scope.close(run.pipes.scope, Exit.void);
    yield* Deferred.await(run.drained);
  });

  /**
   * Runs `create`, which starts the process that opens the other ends. The shim opens an output
   * for writing before it answers, and that waits for a reader.
   */
  const starting = Effect.fnUntraced(function* <A, E, R>(
    id: string,
    settings: Settings,
    create: (paths: ReturnType<typeof pathsOf>) => Effect.Effect<A, E, R>,
  ) {
    const operation = "start container";
    yield* release(id);
    // Empty FIFOs, so that a run never reads what an earlier one left.
    yield* removeHome(id).pipe(
      Effect.andThen(makeHome(id)),
      Effect.andThen(
        Effect.forEach(Object.values(pathsOf(id)), (path) => Fifo.make(libc, path), inOrder),
      ),
      Effect.mapError(failedAs(operation)),
    );
    const pipes = yield* open(operation, id, settings);
    const made = yield* Effect.onError(create(pathsOf(id)), () =>
      Scope.close(pipes.scope, Exit.void),
    );
    yield* begin(id, pipes, settings);
    return made;
  });

  /** Reads on where an earlier alloco stopped. What the process wrote meanwhile waits in the pipes. */
  const adopt = Effect.fnUntraced(function* (id: string, settings: Settings) {
    if (consoleOf(id).run !== null) return;
    const pipes = yield* open("adopt container", id, settings);
    yield* begin(id, pipes, settings, true);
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
    const run = (options.isLive ? console.run : null) ?? console.next;
    const session: Session = yield* Effect.acquireRelease(
      options.output === "streamed"
        ? Queue.bounded<OutputChunk, EngineError | Cause.Done>(STREAMED_CHUNKS)
        : Queue.sliding<OutputChunk, EngineError | Cause.Done>(LOGGED_CHUNKS),
      (queue) => {
        run.sessions.delete(queue);
        return Queue.shutdown(queue);
      },
    );
    run.sessions.add(session);
    if (run.pipes !== null) yield* Deferred.succeed(run.attached, undefined);
    const offline = (cause: unknown) => EngineOffline.make({ operation, cause });
    return {
      output: Stream.fromQueue(session),
      write: (bytes) =>
        Effect.suspend(() => {
          if (!options.console) return Effect.void;
          const write = run.pipes?.write ?? null;
          return write === null
            ? Effect.fail(offline(`Container ${id} is not running.`))
            : Effect.mapError(write(bytes), offline);
        }),
    } satisfies AttachSession;
  });

  const remove = Effect.fnUntraced(function* (id: string) {
    yield* release(id);
    yield* Effect.forEach(consoles.get(id)?.next.sessions ?? [], Queue.end, inOrder);
    consoles.delete(id);
    yield* Effect.mapError(removeHome(id), failedAs("remove container"));
  });

  /** FIFOs for a command in the container, for as long as the scope is open. */
  const command = Effect.fnUntraced(function* (operation: string, id: string, name: string) {
    const mask = yield* maskOf(operation, id);
    const paths = {
      stdout: `${dir}/${id}/${name}.stdout`,
      stderr: `${dir}/${id}/${name}.stderr`,
    };
    const fifo = (path: string) =>
      Effect.acquireRelease(Fifo.make(libc, path), () =>
        Effect.ignore(fs.remove(path, { force: true })),
      );
    yield* makeHome(id).pipe(
      Effect.andThen(Effect.forEach(Object.values(paths), fifo, inOrder)),
      Effect.mapError(failedAs(operation)),
    );
    const { output } = yield* Effect.mapError(
      outputOf(operation, mask, paths),
      failedAs(operation),
    );
    return { paths, output };
  });

  return { attach, adopt, starting, settled, remove, command };
};
