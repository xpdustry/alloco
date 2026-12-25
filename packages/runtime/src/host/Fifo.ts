import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { describe, HostFsError } from "./HostErrors.ts";
import * as Native from "./Native.ts";

const FULL_PIPE_RETRY = "10 millis";

const failed = (operation: string, path: string, { errno }: Native.Failed) =>
  HostFsError.make({ operation, path, detail: Native.errnoName(errno) });

export const make = (libc: Native.ContainerLibc, path: string) =>
  Effect.suspend(() => {
    const made = libc.makeFifo(path);
    return made.ok ? Effect.void : Effect.fail(failed("mkfifo", path, made));
  });

const open = (libc: Native.ContainerLibc, path: string, end: "read" | "write") =>
  Effect.suspend(() => {
    const opened = libc.openFifo(path, end);
    return opened.ok ? Effect.succeed(opened.value) : Effect.fail(failed("open", path, opened));
  });

const read = (fd: Native.FifoFd) => Bun.file(fd).stream().getReader();
type Reading = ReturnType<typeof read>;

export interface Reader {
  readonly fd: Native.FifoFd;
  /**
   * What the FIFO carries, until its last writer closes it. Reading stops without losing buffered
   * bytes, and a later run goes on where this one stopped. A FIFO nobody has opened for writing
   * yet reads as ended.
   */
  readonly bytes: Stream.Stream<Uint8Array, HostFsError>;
}

/** Opens a FIFO for reading. Closing the scope ends a read still in progress. */
export const reader = Effect.fnUntraced(function* (libc: Native.ContainerLibc, path: string) {
  const reading = new Set<Reading>();
  const cancel = (active: Reading) =>
    Effect.ignore(
      Effect.tryPromise({
        try: () => active.cancel(),
        catch: (cause) => describe(cause),
      }),
    );
  const fd = yield* Effect.acquireRelease(open(libc, path, "read"), (opened) =>
    Effect.andThen(
      Effect.forEach(reading, cancel, { concurrency: 1, discard: true }),
      Effect.sync(() => libc.close(opened)),
    ),
  );
  const bytes = Stream.unwrap(
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => {
          const active = read(fd);
          reading.add(active);
          return active;
        }),
        (active) =>
          Effect.andThen(
            cancel(active),
            Effect.sync(() => reading.delete(active)),
          ),
      ),
      (active) =>
        Stream.fromEffectRepeat(
          Effect.tryPromise({
            try: () => active.read(),
            catch: (cause) =>
              HostFsError.make({ operation: "read", path, detail: describe(cause) }),
          }),
        ).pipe(
          Stream.takeWhile((chunk) => !chunk.done),
          Stream.map((chunk) => chunk.value ?? new Uint8Array()),
        ),
    ),
  );
  return { fd, bytes } satisfies Reader;
});

export interface Writer {
  /** Waits for room when the pipe is full. */
  readonly write: (bytes: Uint8Array) => Effect.Effect<void, HostFsError>;
}

export const writer = Effect.fnUntraced(function* (libc: Native.ContainerLibc, path: string) {
  let isOpen = true;
  const fd = yield* Effect.acquireRelease(open(libc, path, "write"), (opened) =>
    Effect.sync(() => {
      isOpen = false;
      libc.close(opened);
    }),
  );
  const write: Writer["write"] = (bytes) =>
    Effect.suspend(() => {
      if (bytes.length === 0) return Effect.void;
      if (!isOpen) {
        return Effect.fail(HostFsError.make({ operation: "write", path, detail: "it is closed" }));
      }
      const written = libc.writeFifo(fd, bytes);
      if (!written.ok) return Effect.fail(failed("write", path, written));
      const rest = write(bytes.subarray(written.value));
      return written.value === 0 ? Effect.delay(rest, FULL_PIPE_RETRY) : rest;
    });
  return { write } satisfies Writer;
});
