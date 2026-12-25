/** Streamed transfers: written or sent a chunk at a time, never held whole. */
import * as NodeTty from "node:tty";

import { Backups, Bytes } from "@alloco/contract";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { HttpClientResponse } from "effect/http";
import * as Ref from "effect/Ref";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as Calls from "./ApiCalls.ts";
import { EXIT, stop } from "./CliErrors.ts";
import * as Render from "./CliRender.ts";
import * as Settings from "./CliSettings.ts";
import * as Input from "./FileInput.ts";

const REDRAW_MILLIS = 250;

const progressLine = (verb: string, sent: number, total: number | undefined) =>
  total === undefined || total === 0
    ? `${verb} ${Bytes.format(sent)}`
    : `${verb} ${Bytes.format(sent)} of ${Bytes.format(total)} (${Math.floor((sent / total) * 100)}%)`;

const draw = (line: string) =>
  Effect.sync(() => {
    process.stderr.write(`\r\u001b[2K${line}`);
  });

/** `uploading 12 MiB in 3.4 s (3.5 MiB/s)`: what a transfer moved, once it ends. */
export const summaryLine = (verb: string, sent: number, millis: number) => {
  const rate = millis > 0 ? ` (${Bytes.format(Math.round((sent * 1000) / millis))}/s)` : "";
  return `${verb} ${Bytes.format(sent)} in ${(millis / 1000).toFixed(1)} s${rate}`;
};

/** Counts the stream's bytes and says them in one line on stderr when it ends whole. */
const summarised = <E, R>(verb: string, stream: Stream.Stream<Uint8Array, E, R>) =>
  Stream.unwrap(
    Effect.map(
      Effect.all([Ref.make(0), Clock.currentTimeMillis], { concurrency: 1 }),
      ([sent, startedAt]) =>
        stream.pipe(
          Stream.tap((chunk) => Ref.update(sent, (total) => total + chunk.length)),
          Stream.concat(
            Stream.fromEffectDrain(
              Effect.flatMap(
                Effect.all([Ref.get(sent), Clock.currentTimeMillis], { concurrency: 1 }),
                ([bytes, now]) =>
                  Effect.sync(() => {
                    process.stderr.write(`${summaryLine(verb, bytes, now - startedAt)}\n`);
                  }),
              ),
            ),
          ),
        ),
    ),
  );

/**
 * Counts a stream's bytes on a terminal's stderr as they pass, `total` when known. Piped, it says
 * one line when the stream ends; with `--json`, the stream passes on unseen.
 */
export const progress = Effect.fn("Transfers.progress")(function* (
  verb: string,
  total: number | undefined,
) {
  const json = yield* Settings.Json;
  const terminal = NodeTty.isatty(2);
  return <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
    json
      ? stream
      : !terminal
        ? summarised(verb, stream)
        : Stream.unwrap(
            Effect.map(Ref.make({ sent: 0, drawnAt: 0 }), (seen) => {
              const tick = (chunk: Uint8Array) =>
                Effect.flatMap(Clock.currentTimeMillis, (now) =>
                  Effect.flatten(
                    Ref.modify(seen, ({ sent, drawnAt }) => {
                      const next = sent + chunk.length;
                      const due = now - drawnAt >= REDRAW_MILLIS || next === total;
                      const shown = due ? draw(progressLine(verb, next, total)) : Effect.void;
                      return [shown, { sent: next, drawnAt: due ? now : drawnAt }] as const;
                    }),
                  ),
                );
              const clear = Effect.flatMap(Ref.get(seen), ({ drawnAt }) =>
                drawnAt === 0 ? Effect.void : draw(""),
              );
              return stream.pipe(Stream.tap(tick), Stream.ensuring(clear));
            }),
          );
});

const sinkOf = (out: string) =>
  out === Input.STDIN
    ? Effect.map(Stdio.Stdio, (stdio) => stdio.stdout({ endOnDone: false }))
    : Effect.map(FileSystem.FileSystem, (fs) => fs.sink(out));

/**
 * Writes `response`'s body to `out` (`-` for stdout) as it arrives. Refusals are decoded before
 * opening the destination. A download cut short removes the partial file and fails, naming `what`.
 */
export const save = Effect.fn("Transfers.save")(function* <A, E, R>(
  response: HttpClientResponse.HttpClientResponse,
  out: string,
  {
    decode,
    what,
    details,
    shown,
  }: {
    readonly decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E, R>;
    readonly what: string;
    readonly details: object;
    readonly shown?: string;
  },
) {
  if (response.status < 200 || response.status >= 300) {
    yield* Calls.call(decode(response));
    return yield* stop(EXIT.failed, `error: node answered HTTP ${response.status}`);
  }
  const written = yield* Ref.make(0);
  const sink = yield* sinkOf(out);
  const length = Number(
    response.headers["content-length"] ?? response.headers[Backups.DOWNLOAD_LENGTH_HEADER],
  );
  const counted =
    shown === undefined || out === Input.STDIN
      ? <E, R>(stream: Stream.Stream<Uint8Array, E, R>) => stream
      : yield* progress(shown, Number.isSafeInteger(length) ? length : undefined);
  yield* response.stream.pipe(
    counted,
    Stream.tap((chunk) => Ref.update(written, (total) => total + chunk.length)),
    Stream.run(sink),
    Effect.catch((error) =>
      Effect.andThen(
        out === Input.STDIN
          ? Effect.void
          : Effect.ignore(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(out))),
        stop(EXIT.failed, `error: download of ${what} failed: ${error.message}`),
      ),
    ),
  );
  if (out === Input.STDIN) return;
  const bytes = yield* Ref.get(written);
  yield* Render.done(`wrote ${Bytes.format(bytes)} to ${out}`, { ...details, bytes });
});
