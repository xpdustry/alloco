import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { fsError, HostFsError } from "./HostErrors.ts";
import * as Native from "./Native.ts";

const FULL_PIPE_RETRY = "10 millis";

const failed = (operation: string, path: string, { errno }: Native.Failed) =>
  HostFsError.make({ operation, path, detail: Native.errnoName(errno) });

export const make = (libc: Native.ContainerLibc, path: string) =>
  Effect.suspend(() => {
    const made = libc.makeFifo(path);
    return made.ok ? Effect.void : failed("mkfifo", path, made);
  });

const open = (libc: Native.ContainerLibc, path: string, end: "read" | "write") =>
  Effect.suspend(() => {
    const opened = libc.openFifo(path, end);
    return opened.ok ? Effect.succeed(opened.value) : failed("open", path, opened);
  });

const read = (fd: number) => Bun.file(fd).stream().getReader();
type Reading = ReturnType<typeof read>;

const cancel = (path: string, reading: Reading) =>
  Effect.ignore(Effect.tryPromise({ try: () => reading.cancel(), catch: fsError("close", path) }));

/**
 * Opens a FIFO for reading. `bytes` ends when the last writer closes it, or at once when nobody has
 * opened it for writing. A later run goes on where one that stopped was, with nothing lost. Closing
 * the scope ends a read still in progress.
 */
export const reader = Effect.fnUntraced(function* (libc: Native.ContainerLibc, path: string) {
  const readings = new Set<Reading>();
  const fd = yield* Effect.acquireRelease(open(libc, path, "read"), (opened) =>
    Effect.andThen(
      Effect.forEach(readings, (reading) => cancel(path, reading), {
        concurrency: 1,
        discard: true,
      }),
      Effect.sync(() => libc.close(opened)),
    ),
  );
  const start = Effect.acquireRelease(
    Effect.sync(() => {
      const reading = read(fd);
      readings.add(reading);
      return reading;
    }),
    (reading) =>
      Effect.andThen(
        cancel(path, reading),
        Effect.sync(() => readings.delete(reading)),
      ),
  );
  const bytes = Stream.unwrap(
    Effect.map(start, (reading) =>
      Stream.fromEffectRepeat(
        Effect.tryPromise({ try: () => reading.read(), catch: fsError("read", path) }),
      ).pipe(
        Stream.takeWhile((chunk) => !chunk.done),
        Stream.map((chunk) => chunk.value ?? new Uint8Array()),
      ),
    ),
  );
  return { fd, bytes };
});

export const writer = Effect.fnUntraced(function* (libc: Native.ContainerLibc, path: string) {
  let isOpen = true;
  const fd = yield* Effect.acquireRelease(open(libc, path, "write"), (opened) =>
    Effect.sync(() => {
      isOpen = false;
      libc.close(opened);
    }),
  );
  /** Waits for room when the pipe is full. */
  const write = (bytes: Uint8Array): Effect.Effect<void, HostFsError> =>
    Effect.suspend(() => {
      if (bytes.length === 0) return Effect.void;
      if (!isOpen) {
        return HostFsError.make({ operation: "write", path, detail: "it is closed" });
      }
      const written = libc.writeFifo(fd, bytes);
      if (!written.ok) return failed("write", path, written);
      const rest = write(bytes.subarray(written.value));
      return written.value === 0 ? Effect.delay(rest, FULL_PIPE_RETRY) : rest;
    });
  return { write };
});
export type Writer = Effect.Success<ReturnType<typeof writer>>;
