/**
 * In-memory ring buffers of numbered build output lines per process. Each process has its own
 * `epoch`; finished builds read from the operation journal use `JOURNAL_EPOCH`.
 */
import type { Ids } from "@alloco/contract";
import { randomHex } from "@alloco/core/crypto/Crypto.ts";
import type { MaskedText } from "@alloco/runtime/engine/Masking.ts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export interface Line {
  readonly seq: number;
  readonly text: string;
}

export interface Page {
  readonly entries: ReadonlyArray<Line>;
  readonly next: number;
  readonly hasMore: boolean;
}

const MAX_BUILDS = 8;
const MAX_LINES = 20_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 16_384;
const PAGE = 1000;

const bytesOf = (line: Line) => Buffer.byteLength(line.text, "utf8");

/** A build's newest lines, appended and trimmed in place so each line is measured twice at most. */
interface Kept {
  readonly lines: Array<Line>;
  bytes: number;
  nextSeq: number;
}

/** Epoch identifier for finished build logs read from the operation journal. */
export const JOURNAL_EPOCH = "journal";

interface Shape {
  /** Per-process sequence epoch so clients reset cursors across restarts. */
  readonly epoch: string;
  readonly append: (build: Ids.BuildId, lines: ReadonlyArray<MaskedText>) => Effect.Effect<void>;
  readonly read: (build: Ids.BuildId, after: number) => Effect.Effect<Option.Option<Page>>;
}

export class BuildLogs extends Context.Service<BuildLogs, Shape>()("alloco/builds/BuildLogs") {}

/** Lines are numbered without gaps, so the first one asked for is found by its number. */
export const pageOf = (lines: ReadonlyArray<Line>, after: number): Page => {
  const start = Math.max(0, after + 1 - (lines[0]?.seq ?? 1));
  const entries = lines.slice(start, start + PAGE);
  return {
    entries,
    next: Option.getOrElse(Arr.last(entries), () => ({ seq: after })).seq,
    hasMore: lines.length > start + entries.length,
  };
};

const make = Effect.gen(function* () {
  // Insertion order is recency: a build appended to moves to the end.
  const rings = new Map<Ids.BuildId, Kept>();
  const epoch = yield* Effect.sync(() => `live-${randomHex(8)}`);

  const append: Shape["append"] = (build, lines) =>
    lines.length === 0
      ? Effect.void
      : Effect.sync(() => {
          const kept = rings.get(build) ?? { lines: [], bytes: 0, nextSeq: 1 };
          rings.delete(build);
          rings.set(build, kept);
          for (const text of lines) {
            const line = {
              seq: kept.nextSeq,
              text:
                text.length > MAX_LINE_CHARS
                  ? `${text.slice(0, MAX_LINE_CHARS)} [truncated]`
                  : text,
            };
            kept.lines.push(line);
            kept.bytes += bytesOf(line);
            kept.nextSeq += 1;
          }
          let dropped = 0;
          while (kept.lines.length - dropped > MAX_LINES || kept.bytes > MAX_BYTES) {
            const oldest = kept.lines[dropped];
            if (oldest === undefined) break;
            kept.bytes -= bytesOf(oldest);
            dropped += 1;
          }
          kept.lines.splice(0, dropped);
          for (const old of rings.keys()) {
            if (rings.size <= MAX_BUILDS) break;
            rings.delete(old);
          }
        });

  const read: Shape["read"] = (build, after) =>
    Effect.sync(() =>
      Option.map(Option.fromNullishOr(rings.get(build)), (kept) => pageOf(kept.lines, after)),
    );

  return BuildLogs.of({ epoch, append, read });
});

export const layer = Layer.effect(BuildLogs, make);
