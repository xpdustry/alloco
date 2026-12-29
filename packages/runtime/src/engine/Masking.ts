import * as Background from "@alloco/core/fibers/Background.ts";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { OutputChunk, RawChunk } from "./EngineTypes.ts";
import { MARKER, Matcher } from "./SecretMatcher.ts";

export { gapsIn } from "./SecretMatcher.ts";

export type MaskedBytes = Uint8Array & Brand.Brand<"MaskedBytes">;
export const MaskedText = Schema.String.pipe(Schema.brand("MaskedText"));
export type MaskedText = typeof MaskedText.Type;

/** The start of a secret this long is masked when its rest does not come in time. */
const TELLING = 4;
/** How long the start of a secret waits for its rest: a shorter one is often just a word's end. */
const waitOf = (length: number) => (length < TELLING ? 100 : 1000);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MARKER_BYTES = encoder.encode(MARKER);
const NOTHING = new Uint8Array();

const maskedBytes = Brand.nominal<MaskedBytes>();
const maskedText = (text: string) => MaskedText.make(text);

/** A line alloco wrote itself. Never for text that a process printed. */
export const ownText = maskedText;

export const joinLines = (lines: ReadonlyArray<MaskedText>) => maskedText(`${lines.join("\n")}\n`);

/** The lines of `text`, without the line breaks at its end. */
export const splitLines = (text: MaskedText) => text.trimEnd().split("\n").map(maskedText);

export const decode = (bytes: MaskedBytes): MaskedText => maskedText(decoder.decode(bytes));

/** The last `max` bytes of `kept` and what follows, from the first whole character on. */
export const tailOf = (chunks: ReadonlyArray<MaskedBytes>, max: number): MaskedBytes => {
  const all = Buffer.concat(chunks);
  if (all.length <= max) return maskedBytes(all);
  let start = all.length - max;
  while (start < all.length && ((all[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return maskedBytes(all.subarray(start));
};

export const encode = (text: MaskedText): MaskedBytes => maskedBytes(encoder.encode(text));

type Span = ReturnType<Matcher["scan"]>["spans"][number];

/** `text` between `from` and `to` with a marker for `spans`. `isMarked`: so did what came before. */
const cover = (
  text: Uint8Array,
  spans: ReadonlyArray<Span>,
  { from = 0, to = text.length, isMarked = false } = {},
) => {
  const parts: Array<Uint8Array> = [];
  let at = from;
  let isLast = isMarked;
  for (const { start, end } of spans) {
    if (end <= at) continue;
    if (start > at) parts.push(text.subarray(at, start));
    if (start > at || !isLast) parts.push(MARKER_BYTES);
    isLast = true;
    at = end;
  }
  if (to > at) {
    parts.push(text.subarray(at, to));
    isLast = false;
    at = to;
  }
  const [only] = parts;
  const bytes = parts.length === 1 && only !== undefined ? only : Buffer.concat(parts);
  return { bytes: maskedBytes(bytes), at, isMarked: isLast };
};

/** One stream of output, such as a process' stdout. */
interface Masker {
  /** Holds back only the end of `bytes` that may begin a secret. */
  readonly push: (bytes: Uint8Array) => MaskedBytes;
  /** Where in the stream what is held back starts, and for how many milliseconds it may wait. */
  readonly held: () => { readonly from: number; readonly ms: number } | undefined;
  /**
   * Shows what waited too long. The rest of a secret that comes later is still masked. Half a
   * terminal code after the start of a secret stays back: clients would show a part of it as text.
   */
  readonly settle: () => MaskedBytes;
  /** Shows all that is left. */
  readonly end: () => MaskedBytes;
}

const maskerOf = (matcherNow: () => Matcher): Masker => {
  /** The end of the input that may begin a secret, of which the first `shown` bytes are already out. */
  let held: Uint8Array = NOTHING;
  let shown = 0;
  let isMarked = false;
  let taken = 0;
  let telling = 0;
  let isSettled = false;

  const run = (bytes: Uint8Array, isLate: boolean, isEnd = false) => {
    const matcher = matcherNow();
    if (held.length === 0 && matcher.isEmpty) return maskedBytes(bytes);
    const text = held.length === 0 ? bytes : Buffer.concat([held, bytes]);
    const { spans, open, wait, rest, codeAt } = matcher.scan(text);
    const before = spans.filter(({ start }) => start < open);
    const hidden = Math.max(before.at(-1)?.end ?? -1, isMarked ? shown : -1);
    const isCut = isLate && rest > 0 && (rest >= TELLING || hidden >= open);
    const last = isEnd || isCut || codeAt < open ? text.length : codeAt;
    const to = isLate ? last : wait;
    // What is shown after `open` can have whole secrets too.
    const covered = isCut
      ? [...before, { start: open, end: text.length }]
      : spans.filter(({ start }) => start < to);
    const out = cover(text, covered, { from: shown, to, isMarked });
    held = text.slice(open);
    taken += bytes.length;
    telling = rest;
    isSettled = isLate;
    shown = Math.max(0, out.at - open);
    isMarked = out.isMarked;
    return out.bytes;
  };

  return {
    push: (bytes) => run(bytes, false),
    held: () =>
      !isSettled && held.length > shown
        ? { from: taken - held.length, ms: waitOf(telling) }
        : undefined,
    settle: () => run(NOTHING, true),
    end: () => run(NOTHING, true, true),
  };
};

/** The secrets that the output of one container may show. */
export interface Mask {
  readonly masker: () => Masker;
  /** For whole lines: only complete secrets are replaced. */
  readonly text: (text: string) => MaskedText;
}

type Secrets = ReadonlyArray<Redacted.Redacted<string>>;

/**
 * Masks `started`, and every value that `current` ever had: after a rotation, the process still
 * has the old one. `current` returns the same array until a secret changes.
 */
export const make = (started: Secrets, current: () => Secrets = () => started): Mask => {
  const known = new Set(Arr.map(started, Redacted.value));
  let matcher: Matcher | undefined;
  let seen: Secrets | undefined;

  const matcherNow = () => {
    const now = current();
    if (matcher !== undefined && now === seen) return matcher;
    seen = now;
    const before = known.size;
    for (const secret of now) known.add(Redacted.value(secret));
    if (matcher !== undefined && known.size === before) return matcher;
    matcher = new Matcher(known);
    return matcher;
  };

  return {
    masker: () => maskerOf(matcherNow),
    text: (text) => {
      const bytes = encoder.encode(text);
      const { spans } = matcherNow().scan(bytes, true);
      return maskedText(spans.length === 0 ? text : decoder.decode(cover(bytes, spans).bytes));
    },
  };
};

const STREAMS = ["stdout", "stderr"] as const;

/**
 * `chunks` with their secrets masked. What may begin one is only held back for a moment. `rest` is
 * what is still held when reading stops early.
 */
export const masked = <E, R>(mask: Mask, chunks: Stream.Stream<RawChunk, E, R>) => {
  const maskers = { stdout: mask.masker(), stderr: mask.masker() };
  const left = (how: "settle" | "end", streams: ReadonlyArray<OutputChunk["stream"]> = STREAMS) =>
    Arr.map(streams, (stream): OutputChunk => ({ stream, chunk: maskers[stream][how]() })).filter(
      ({ chunk }) => chunk.length > 0,
    );
  const push = Arr.map(({ stream, chunk }: RawChunk): OutputChunk => ({
    stream,
    chunk: maskers[stream].push(chunk),
  }));
  const output = Stream.transformPull(chunks, (pull, scope) =>
    Effect.sync(() => {
      let pending: Fiber.Fiber<Effect.Success<typeof pull>, Effect.Error<typeof pull>> | undefined;
      const holds = { stdout: { from: -1, since: 0 }, stderr: { from: -1, since: 0 } };
      let hasEnded = false;

      const dueAt = (stream: OutputChunk["stream"], now: number) => {
        const held = maskers[stream].held();
        if (held?.from !== holds[stream].from)
          holds[stream] = { from: held?.from ?? -1, since: now };
        return held === undefined ? Infinity : holds[stream].since + held.ms;
      };

      const read = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const due = { stdout: dueAt("stdout", now), stderr: dueAt("stderr", now) };
        const first = Math.min(due.stdout, due.stderr);
        if (first === Infinity && pending === undefined) return yield* Effect.map(pull, push);
        pending ??= yield* Background.forkIn(scope)(pull);
        const pulled = yield* first === Infinity
          ? Effect.asSome(Fiber.join(pending))
          : Effect.timeoutOption(Fiber.join(pending), Math.max(0, first - now));
        if (Option.isNone(pulled))
          return left(
            "settle",
            STREAMS.filter((stream) => due[stream] === first),
          );
        pending = undefined;
        return push(pulled.value);
      });

      const next: Pull.Pull<Arr.NonEmptyReadonlyArray<OutputChunk>, E, void, R> = Effect.gen(
        function* () {
          if (hasEnded) return yield* Cause.done();
          const out = (yield* read).filter(({ chunk }) => chunk.length > 0);
          return Arr.isReadonlyArrayNonEmpty(out) ? out : yield* next;
        },
      );
      return Pull.catchDone(next, () => {
        hasEnded = true;
        const rest = left("end");
        return Arr.isReadonlyArrayNonEmpty(rest) ? Effect.succeed(rest) : Cause.done();
      });
    }),
  );
  return { output, rest: () => left("end") };
};
