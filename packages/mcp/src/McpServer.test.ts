import { assert, describe, it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as McpServer from "./McpServer.ts";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const Answer = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.NullOr(Schema.Int),
    error: Schema.optionalKey(Schema.Struct({ code: Schema.Int })),
  }),
);
const readAnswer = Schema.decodeEffect(Answer);

const line = (id: number, method: string, params: string) =>
  encoder.encode(`{"jsonrpc":"2.0","id":${id},"method":"${method}","params":${params}}\n`);

const INITIALIZE = line(
  1,
  "initialize",
  '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"é€","version":"1"}}',
);

/** What the stdio server answers to `chunks` until its stdin ends. */
const answered = Effect.fn("answered")(function* (chunks: ReadonlyArray<Uint8Array>) {
  const written: Array<string> = [];
  const stdio = Stdio.layerTest({
    stdin: Stream.fromIterable(chunks),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => written.push(typeof chunk === "string" ? chunk : decoder.decode(chunk))),
      ),
  });
  const http = HttpClient.make(() => Effect.die("no tool was called"));
  // The server ends by interrupting whoever launched it.
  const serving = yield* Layer.launch(McpServer.stdio(http, Effect.succeed("http://node"))).pipe(
    Effect.provide(stdio),
    Effect.forkChild,
  );
  yield* Fiber.await(serving);
  const lines = Arr.filter(written.join("").split("\n"), (text) => text !== "");
  const answers = yield* Effect.forEach(lines, (text) => Effect.orDie(readAnswer(text)), {
    concurrency: 1,
  });
  return answers.map(({ error, id }) => [id, error?.code ?? "ok"]);
});

describe("mcp/McpServer stdio", () => {
  it.live("reads messages whole, however stdin cuts them", () =>
    Effect.gen(function* () {
      const bytes = [...INITIALIZE, ...line(2, "ping", "{}")];
      const answers = yield* answered(bytes.map((byte) => Uint8Array.of(byte)));
      assert.deepStrictEqual(answers, [
        [1, "ok"],
        [2, "ok"],
      ]);
    }),
  );

  it.live("answers a line it cannot read with an error, and goes on with the next", () =>
    Effect.gen(function* () {
      const answers = yield* answered([
        INITIALIZE,
        encoder.encode("not json\n"),
        Uint8Array.of(0x22, 0xc3, 0x28, 0x22, 0x0a),
        ...Arr.replicate(encoder.encode("x".repeat(MiB)), 17),
        encoder.encode("\n"),
        line(2, "ping", "{}"),
      ]);
      assert.sameDeepMembers(answers, [
        [1, "ok"],
        [null, -32700],
        [null, -32700],
        [null, -32700],
        [2, "ok"],
      ]);
    }),
  );
});
