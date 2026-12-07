import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { EngineError } from "./Errors.ts";
import type { OutputChunk } from "./Objects.ts";

/*
 * Docker's stream for logs and attach without a TTY: frames of an 8-byte header
 * `[stream, 0, 0, 0, size as big-endian uint32]` and `size` payload bytes. Stream 1 is stdout,
 * 2 stderr, 3 a daemon error (fails the stream), and 0 (stdin echo) is dropped.
 */
const HEADER_BYTES = 8;
const STREAM_ERROR = 3;
const STREAMS: Readonly<Record<number, OutputChunk["stream"]>> = { 1: "stdout", 2: "stderr" };
const decoder = new TextDecoder();

export interface DemuxState {
  readonly pending: Uint8Array;
}

export const initial: DemuxState = { pending: new Uint8Array(0) };

export interface Fed {
  readonly state: DemuxState;
  readonly chunks: ReadonlyArray<OutputChunk>;
  readonly invalid: boolean;
  readonly error: string | undefined;
}

const joined = (a: Uint8Array, b: Uint8Array) => {
  if (a.length === 0) return b;
  const both = new Uint8Array(a.length + b.length);
  both.set(a);
  both.set(b, a.length);
  return both;
};

export const feed = (state: DemuxState, chunk: Uint8Array): Fed => {
  const chunks: Array<OutputChunk> = [];
  let rest = joined(state.pending, chunk);
  while (rest.length >= HEADER_BYTES) {
    if (rest[1] !== 0 || rest[2] !== 0 || rest[3] !== 0) {
      return { state: { pending: rest.slice() }, chunks, invalid: true, error: undefined };
    }
    const end =
      HEADER_BYTES + new DataView(rest.buffer, rest.byteOffset, HEADER_BYTES).getUint32(4);
    if (rest.length < end) break;
    const type = rest[0] ?? 0;
    if (type === STREAM_ERROR) {
      const detail = Str.trim(decoder.decode(rest.subarray(HEADER_BYTES, end)));
      return {
        state: { pending: new Uint8Array(0) },
        chunks,
        invalid: false,
        error: detail === "" ? "engine stream error" : detail,
      };
    }
    const stream = STREAMS[type];
    if (stream !== undefined && end > HEADER_BYTES) {
      chunks.push({ stream, chunk: rest.slice(HEADER_BYTES, end) });
    }
    rest = rest.subarray(end);
  }
  return { state: { pending: rest.slice() }, chunks, invalid: false, error: undefined };
};

const broken = (operation: string, detail: string) =>
  Result.fail(EngineError.make({ operation, detail }));

/** Demultiplexes Docker's non-TTY framed stream, failing on invalid headers, stream-3 daemon errors, or truncated tails. */
export const demultiplex =
  (operation: string) =>
  <E, R>(bytes: Stream.Stream<Uint8Array, E, R>): Stream.Stream<OutputChunk, E | EngineError, R> =>
    bytes.pipe(
      Stream.mapAccum(
        () => ({ state: initial, halted: false }),
        (accumulated, chunk) => {
          if (accumulated.halted) return [accumulated, []] as const;
          const fed = feed(accumulated.state, chunk);
          const found: Array<Result.Result<OutputChunk, EngineError>> = Arr.map(
            fed.chunks,
            Result.succeed,
          );
          if (fed.invalid) found.push(broken(operation, "the engine's output is not in frames"));
          if (fed.error !== undefined) found.push(broken(operation, fed.error));
          return [
            { state: fed.state, halted: fed.invalid || fed.error !== undefined },
            found,
          ] as const;
        },
        {
          onHalt: ({ state, halted }) =>
            halted || state.pending.length === 0
              ? []
              : [broken(operation, "the engine's output ended inside a frame")],
        },
      ),
      Stream.mapEffect(Effect.fromResult),
    );
