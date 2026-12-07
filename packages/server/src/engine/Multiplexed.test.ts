import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as Multiplexed from "./Multiplexed.ts";
import type { OutputChunk } from "./Objects.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const frame = (stream: number, text: string) => {
  const payload = encoder.encode(text);
  const bytes = new Uint8Array(8 + payload.length);
  bytes[0] = stream;
  new DataView(bytes.buffer).setUint32(4, payload.length);
  bytes.set(payload, 8);
  return bytes;
};

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const all = new Uint8Array(Arr.reduce(parts, 0, (total, part) => total + part.length));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
};

/** `bytes` cut at every `size`th byte. */
const chunked = (bytes: Uint8Array, size: number) =>
  Arr.map(Arr.range(0, Math.ceil(bytes.length / size) - 1), (index) =>
    bytes.slice(index * size, (index + 1) * size),
  );

const texts = (chunks: ReadonlyArray<OutputChunk>) =>
  Arr.map(chunks, (chunk) => `${chunk.stream}:${decoder.decode(chunk.chunk)}`);

const demux = (parts: ReadonlyArray<Uint8Array>) =>
  Stream.fromIterable(parts).pipe(Multiplexed.demultiplex("test"), Stream.runCollect);

const wire = concat([
  frame(1, "Starting server\n"),
  frame(2, "WARN low memory\n"),
  frame(1, ""),
  frame(0, "echoed stdin"),
  frame(1, "Done (3.2s)!\n"),
]);

describe("engine/Multiplexed", () => {
  it.effect("reads stdout and stderr frames, dropping empty and stdin frames", () =>
    Effect.gen(function* () {
      const chunks = yield* demux([wire]);
      assert.deepStrictEqual(texts(chunks), [
        "stdout:Starting server\n",
        "stderr:WARN low memory\n",
        "stdout:Done (3.2s)!\n",
      ]);
    }),
  );

  it.effect("gives the same frames however the bytes are split", () =>
    Effect.gen(function* () {
      const collected = yield* demux([wire]);
      const whole = texts(collected);
      const sizes = [1, 3, 7, 8, 9, 13, wire.length];
      const splits = yield* Effect.forEach(sizes, (size) => demux(chunked(wire, size)), {
        concurrency: 1,
      });
      for (const split of splits) {
        assert.deepStrictEqual(texts(split), whole);
      }
    }),
  );

  it("feeds incrementally, keeping a split header pending", () => {
    const bytes = frame(2, "oops");
    const first = Multiplexed.feed(Multiplexed.initial, bytes.slice(0, 5));
    assert.deepStrictEqual(first.chunks, []);
    assert.strictEqual(first.state.pending.length, 5);
    const second = Multiplexed.feed(first.state, bytes.slice(5));
    assert.deepStrictEqual(texts(second.chunks), ["stderr:oops"]);
    assert.strictEqual(second.state.pending.length, 0);
  });

  it.effect("fails on a stream that ends inside a frame", () =>
    Effect.gen(function* () {
      const truncated = wire.slice(0, wire.length - 3);
      const error = yield* Effect.flip(demux([truncated]));
      assert.strictEqual(error.detail, "the engine's output ended inside a frame");
    }),
  );

  it.effect("fails on bytes that are not frames, after the frames before them", () =>
    Effect.gen(function* () {
      const garbage = concat([frame(1, "ok"), encoder.encode("not a frame header")]);
      const chunks: Array<OutputChunk> = [];
      const error = yield* Stream.fromIterable([garbage]).pipe(
        Multiplexed.demultiplex("test"),
        Stream.runForEach((chunk) => Effect.sync(() => chunks.push(chunk))),
        Effect.flip,
      );
      assert.deepStrictEqual(texts(chunks), ["stdout:ok"]);
      assert.strictEqual(error.detail, "the engine's output is not in frames");
    }),
  );

  it.effect("fails with EngineError on stream-3 daemon error frames", () =>
    Effect.gen(function* () {
      const solo = yield* Effect.flip(demux([frame(3, "failed to read container log\n")]));
      assert.strictEqual(solo._tag, "EngineError");
      assert.strictEqual(solo.detail, "failed to read container log");

      const chunks: Array<OutputChunk> = [];
      const after = yield* Stream.fromIterable([
        concat([frame(1, "before\n"), frame(3, "daemon error")]),
      ]).pipe(
        Multiplexed.demultiplex("logs"),
        Stream.runForEach((chunk) => Effect.sync(() => chunks.push(chunk))),
        Effect.flip,
      );
      assert.deepStrictEqual(texts(chunks), ["stdout:before\n"]);
      assert.include(after, { _tag: "EngineError", operation: "logs", detail: "daemon error" });
    }),
  );
});
