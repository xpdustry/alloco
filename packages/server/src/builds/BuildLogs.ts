/**
 * In-memory ring buffers of numbered build output lines per process. Each process has its own
 * `epoch`; finished builds read from the operation journal use `JOURNAL_EPOCH`.
 */
import type { Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { randomHex } from "#crypto/Crypto.ts";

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
const encoder = new TextEncoder();

const bounded = (lines: ReadonlyArray<Line>) => {
  let bytes = 0;
  let start = lines.length;
  while (start > 0 && lines.length - start < MAX_LINES) {
    const line = lines[start - 1];
    if (line === undefined) break;
    bytes += encoder.encode(line.text).length;
    if (bytes > MAX_BYTES) break;
    start -= 1;
  }
  return lines.slice(start);
};

interface Kept {
  readonly lines: ReadonlyArray<Line>;
  readonly nextSeq: number;
}

/** Epoch identifier for finished build logs read from the operation journal. */
export const JOURNAL_EPOCH = "journal";

interface Shape {
  /** Per-process sequence epoch so clients reset cursors across restarts. */
  readonly epoch: string;
  readonly append: (build: Ids.BuildId, lines: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Returns up to one page of lines after `after`, or `None` if this process holds no buffer for `build`. */
  readonly read: (build: Ids.BuildId, after: number) => Effect.Effect<Option.Option<Page>>;
}

export class BuildLogs extends Context.Service<BuildLogs, Shape>()("alloco/builds/BuildLogs") {}

export const pageOf = (lines: ReadonlyArray<Line>, after: number): Page => {
  const newer = Arr.filter(lines, (line) => line.seq > after);
  const entries = Arr.take(newer, PAGE);
  return {
    entries,
    next: Option.getOrElse(Arr.last(entries), () => ({ seq: after })).seq,
    hasMore: newer.length > entries.length,
  };
};

const make = Effect.gen(function* () {
  // Insertion order is recency: a build appended to moves to the end.
  const rings = yield* Ref.make<ReadonlyMap<Ids.BuildId, Kept>>(new Map());
  const epoch = yield* Effect.sync(() => `live-${randomHex(8)}`);

  const append: Shape["append"] = (build, lines) =>
    lines.length === 0
      ? Effect.void
      : Ref.update(rings, (current) => {
          const kept = current.get(build) ?? { lines: [], nextSeq: 1 };
          const numbered = Arr.map(lines, (text, index) => ({
            seq: kept.nextSeq + index,
            text:
              text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)} [truncated]` : text,
          }));
          const next = new Map(current);
          next.delete(build);
          next.set(build, {
            lines: bounded([...kept.lines, ...numbered]),
            nextSeq: kept.nextSeq + lines.length,
          });
          for (const old of next.keys()) {
            if (next.size <= MAX_BUILDS) break;
            next.delete(old);
          }
          return next;
        });

  const read: Shape["read"] = (build, after) =>
    Effect.map(Ref.get(rings), (current) =>
      Option.map(Option.fromNullishOr(current.get(build)), (kept) => pageOf(kept.lines, after)),
    );

  return BuildLogs.of({ epoch, append, read });
});

export const layer = Layer.effect(BuildLogs, make);
