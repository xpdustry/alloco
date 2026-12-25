/**
 * Frames stdin before Effect's MCP stdio transport parses it.
 * Effect's transport handles malformed JSON (-32700), non-JSON-RPC values (-32600), and blank
 * lines, but decodes UTF-8 leniently (turning invalid bytes into U+FFFD) and defects past its
 * buffer cap, losing line alignment. This layer splits lines at the byte level so unterminated
 * lines stay bounded and multi-byte characters split across chunks stay intact: oversized lines
 * return -32600, invalid UTF-8 returns -32700, and valid lines reach the transport whole.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

const MAX_LINE_BYTES = 16 * 1024 * 1024;

const NEWLINE = 0x0a;

const PARSE_ERROR =
  '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error: each line must be one UTF-8 JSON-RPC message."}}\n';
const TOO_LARGE =
  '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request: message exceeds maximum line size."}}\n';

const decoder = new TextDecoder("utf-8", { fatal: true });

const isUtf8 = (bytes: Uint8Array) => {
  try {
    decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
};

type Line = Uint8Array | "tooLarge";

const concat = (parts: ReadonlyArray<Uint8Array>, size: number): Uint8Array => {
  if (parts.length === 1 && parts[0] !== undefined) return parts[0];
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
};

const splitLines = <E, R>(
  input: Stream.Stream<Uint8Array, E, R>,
  maxLineBytes: number,
): Stream.Stream<Line, E, R> =>
  Stream.suspend(() => {
    let parts: Array<Uint8Array> = [];
    let size = 0;
    let skipping = false;

    const take = (segment: Uint8Array, terminated: boolean): Line | undefined => {
      if (skipping) {
        skipping = !terminated;
        return undefined;
      }
      const content = terminated ? segment.length - 1 : segment.length;
      if (size + content > maxLineBytes) {
        parts = [];
        size = 0;
        skipping = !terminated;
        return "tooLarge";
      }
      parts.push(segment);
      size += segment.length;
      if (!terminated) return undefined;
      const line = concat(parts, size);
      parts = [];
      size = 0;
      return line;
    };

    const lines = (chunk: Uint8Array): Array<Line> => {
      const found: Array<Line> = [];
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(NEWLINE, start);
        const terminated = end !== -1;
        const stop = terminated ? end + 1 : chunk.length;
        const line = take(chunk.subarray(start, stop), terminated);
        if (line !== undefined) found.push(line);
        start = stop;
      }
      return found;
    };

    const tail = Stream.suspend(() =>
      skipping || size === 0
        ? Stream.empty
        : Stream.make(concat([...parts, Uint8Array.of(NEWLINE)], size + 1)),
    );

    return input.pipe(
      Stream.flatMap((chunk) => Stream.fromIterable(lines(chunk))),
      Stream.concat(tail),
    );
  });

const framed = (stdio: Stdio.Stdio, maxLineBytes: number): Stdio.Stdio => {
  const reply = (line: string) =>
    Stream.fromEffectDrain(Stream.run(Stream.make(line), stdio.stdout()));
  return Stdio.make({
    args: stdio.args,
    stdinIsTerminal: stdio.stdinIsTerminal,
    stdoutIsTerminal: stdio.stdoutIsTerminal,
    stderrIsTerminal: stdio.stderrIsTerminal,
    stdout: (options) => stdio.stdout(options),
    stderr: (options) => stdio.stderr(options),
    stdin: splitLines(stdio.stdin, maxLineBytes).pipe(
      Stream.flatMap((line) => {
        if (line === "tooLarge") return reply(TOO_LARGE);
        return isUtf8(line) ? Stream.make(line) : reply(PARSE_ERROR);
      }),
    ),
  });
};

export const layerWith = (maxLineBytes = MAX_LINE_BYTES) =>
  Layer.effect(
    Stdio.Stdio,
    Effect.map(Stdio.Stdio, (stdio) => framed(stdio, maxLineBytes)),
  );

export const layer = layerWith();
