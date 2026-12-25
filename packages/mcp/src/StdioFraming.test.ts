import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Framing from "./StdioFraming.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What the framed stdin yields for these raw chunks, and what it wrote back on stdout. */
const framedBytes = Effect.fn("framedBytes")(function* (
  chunks: ReadonlyArray<Uint8Array>,
  maxLineBytes?: number,
) {
  const written: Array<string> = [];
  const raw = Stdio.layerTest({
    stdin: Stream.fromIterable(chunks),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => written.push(typeof chunk === "string" ? chunk : decoder.decode(chunk))),
      ),
  });
  const framing = maxLineBytes === undefined ? Framing.layer : Framing.layerWith(maxLineBytes);
  const stdio = yield* Effect.provide(Stdio.Stdio, framing.pipe(Layer.provide(raw)));
  const lines = yield* Stream.runCollect(Stream.map(stdio.stdin, (bytes) => decoder.decode(bytes)));
  return { lines, written };
});

const framed = (chunks: ReadonlyArray<string>, maxLineBytes?: number) =>
  framedBytes(
    chunks.map((chunk) => encoder.encode(chunk)),
    maxLineBytes,
  );

describe("mcp/Framing", () => {
  it.effect("hands on one whole line at a time, however stdin chunks them", () =>
    Effect.gen(function* () {
      const { lines, written } = yield* framed([
        '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0",',
        '"id":2,"method":"ping"}\r\n   \nnot json\n',
        '{"jsonrpc":"2.0","id":3,"method":"ping"}',
      ]);
      assert.deepStrictEqual(lines, [
        '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
        '{"jsonrpc":"2.0","id":2,"method":"ping"}\r\n',
        "   \n",
        "not json\n",
        '{"jsonrpc":"2.0","id":3,"method":"ping"}\n',
      ]);
      assert.deepStrictEqual(written, []);
    }),
  );

  it.effect("answers a line that is not UTF-8 with a parse error, and reads on", () =>
    Effect.gen(function* () {
      const valid = '{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
      const { lines, written } = yield* framedBytes([
        encoder.encode('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"'),
        Uint8Array.of(0xc3, 0x28),
        encoder.encode(`"}}\n${valid}`),
      ]);
      assert.deepStrictEqual(lines, [valid]);
      assert.lengthOf(written, 1);
      assert.include(written[0], '"id":null');
      assert.include(written[0], '"code":-32700');
    }),
  );

  it.effect(
    "rejects lines exceeding the byte cap without buffering them and recovers on newline",
    () =>
      Effect.gen(function* () {
        const huge = `{"jsonrpc":"2.0","id":1,"method":"${"a".repeat(200)}"}\n`;
        const valid = '{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
        const { lines, written } = yield* framed([huge.slice(0, 80), huge.slice(80), valid], 64);
        assert.deepStrictEqual(lines, [valid]);
        assert.lengthOf(written, 1);
        assert.include(written[0], '"code":-32600');
      }),
  );

  it.effect("reassembles multi-byte UTF-8 characters split across chunk boundaries", () =>
    Effect.gen(function* () {
      const message = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"euro":"€"}}\n';
      const bytes = encoder.encode(message);
      const euroOffset = bytes.indexOf(0xe2);
      assert.isAbove(euroOffset, 0);
      const { lines, written } = yield* framedBytes([
        bytes.subarray(0, euroOffset + 1),
        bytes.subarray(euroOffset + 1, euroOffset + 2),
        bytes.subarray(euroOffset + 2),
      ]);
      assert.deepStrictEqual(lines, [message]);
      assert.deepStrictEqual(written, []);
    }),
  );
});
