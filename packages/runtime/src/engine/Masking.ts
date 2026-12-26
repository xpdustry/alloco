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
import { Matcher } from "./SecretMatcher.ts";
import * as SecretPatterns from "./SecretPatterns.ts";

export const { isMaskable } = SecretPatterns;

export type MaskedBytes = Uint8Array & Brand.Brand<"MaskedBytes">;
export const MaskedText = Schema.String.pipe(Schema.brand("MaskedText"));
export type MaskedText = typeof MaskedText.Type;

/** How long bytes that may begin a secret wait for the bytes after them. */
export const HOLD_MS = 100;
/** The start of a secret this long is masked when its rest does not come in time. */
const TELLING = 8;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MARKER_BYTES = encoder.encode(SecretPatterns.MARKER);
const NOTHING = new Uint8Array();

const maskedBytes = Brand.nominal<MaskedBytes>();
const maskedText = (text: string) => MaskedText.make(text);

/** A line alloco wrote itself. Never for text that a process printed. */
export const ownText = maskedText;

export const EMPTY = maskedText("");

export const linesOf = (lines: ReadonlyArray<MaskedText>) => maskedText(`${lines.join("\n")}\n`);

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
  readonly isHolding: () => boolean;
  /** Shows what waited too long. The rest of a secret that comes later is still masked. */
  readonly settle: () => MaskedBytes;
}

const maskerOf = (matcherNow: () => Matcher): Masker => {
  /** The end of the input that may begin a secret, of which the first `shown` bytes are already out. */
  let held: Uint8Array = NOTHING;
  let shown = 0;
  let isMarked = false;

  const run = (bytes: Uint8Array, isLate: boolean) => {
    const matcher = matcherNow();
    if (held.length === 0 && matcher.isEmpty) return maskedBytes(bytes);
    const text = held.length === 0 ? bytes : Buffer.concat([held, bytes]);
    const { spans, open, wait, rest } = matcher.scan(text);
    const before = spans.filter(({ start }) => start < open);
    const hidden = Math.max(before.at(-1)?.end ?? -1, isMarked ? shown : -1);
    const isCut = isLate && rest > 0 && (rest >= TELLING || hidden >= open);
    const out = cover(
      text,
      isCut ? [...before, { start: open, end: text.length }] : isLate ? spans : before,
      { from: shown, to: isLate ? text.length : wait, isMarked },
    );
    held = text.slice(open);
    shown = Math.max(0, out.at - open);
    isMarked = out.isMarked;
    return out.bytes;
  };

  return {
    push: (bytes) => run(bytes, false),
    isHolding: () => held.length > shown,
    settle: () => run(NOTHING, true),
  };
};

/** The secrets that the output of one container may show. */
export interface Mask {
  readonly masker: () => Masker;
  /** For whole lines: only complete secrets are replaced. */
  readonly text: (text: string) => MaskedText;
  /** Warns, once for each change, when there are too many secrets to look for in every form. */
  readonly warn: Effect.Effect<void>;
}

type Secrets = ReadonlyArray<Redacted.Redacted<string>>;

/**
 * Masks `started`, and every value that `current` ever had: after a rotation, the process still
 * has the old one. `current` returns the same array until a secret changes.
 */
export const make = (
  started: Secrets,
  current: () => Secrets = () => started,
  labels: Readonly<Record<string, string>> = {},
): Mask => {
  const known = new Set(Arr.map(started, Redacted.value));
  let matcher: Matcher | undefined;
  let seen: Secrets | undefined;
  let isWarned = true;

  const matcherNow = () => {
    const now = current();
    if (matcher !== undefined && now === seen) return matcher;
    seen = now;
    const before = known.size;
    for (const secret of now) known.add(Redacted.value(secret));
    if (matcher !== undefined && known.size === before) return matcher;
    const { patterns, isWhole } = SecretPatterns.ofAll(known);
    isWarned = isWhole;
    matcher = new Matcher(patterns);
    return matcher;
  };

  return {
    masker: () => maskerOf(matcherNow),
    text: (text) => {
      const bytes = encoder.encode(text);
      const { spans } = matcherNow().scan(bytes, true);
      return maskedText(spans.length === 0 ? text : decoder.decode(cover(bytes, spans).bytes));
    },
    warn: Effect.suspend(() => {
      if (isWarned) return Effect.void;
      isWarned = true;
      return Effect.annotateLogs(
        Effect.logWarning("too many or too long secrets: some are not masked in every form"),
        labels,
      );
    }),
  };
};

/**
 * `chunks` with their secrets masked. What may begin one is shown after `HOLD_MS` if nothing follows it.
 * `rest` is what is still held when reading stops early.
 */
export const masked = <E, R>(mask: Mask, chunks: Stream.Stream<RawChunk, E, R>) => {
  const maskers = { stdout: mask.masker(), stderr: mask.masker() };
  const settle = () =>
    Arr.filter(
      Arr.map(["stdout", "stderr"] as const, (stream): OutputChunk => ({
        stream,
        chunk: maskers[stream].settle(),
      })),
      ({ chunk }) => chunk.length > 0,
    );
  const output = Stream.transformPull(chunks, (pull, scope) =>
    Effect.sync(() => {
      let pending: Fiber.Fiber<Effect.Success<typeof pull>, Effect.Error<typeof pull>> | undefined;
      let settleAt: number | undefined;
      let hasEnded = false;

      const read = Effect.gen(function* () {
        if (!maskers.stdout.isHolding() && !maskers.stderr.isHolding()) {
          settleAt = undefined;
          const pulled = yield* pending === undefined ? pull : Fiber.join(pending);
          pending = undefined;
          return Option.some(pulled);
        }
        const now = yield* Clock.currentTimeMillis;
        settleAt ??= now + HOLD_MS;
        pending ??= yield* Background.forkIn(scope)(pull);
        const pulled = yield* Effect.timeoutOption(
          Fiber.join(pending),
          Math.max(0, settleAt - now),
        );
        if (Option.isSome(pulled)) pending = undefined;
        return pulled;
      });

      const next: Pull.Pull<Arr.NonEmptyReadonlyArray<OutputChunk>, E, void, R> = Effect.gen(
        function* () {
          if (hasEnded) return yield* Cause.done();
          const pulled = yield* read;
          const out = Option.match(pulled, {
            onNone: settle,
            onSome: Arr.map(({ stream, chunk }): OutputChunk => ({
              stream,
              chunk: maskers[stream].push(chunk),
            })),
          }).filter(({ chunk }) => chunk.length > 0);
          yield* mask.warn;
          return Arr.isReadonlyArrayNonEmpty(out) ? out : yield* next;
        },
      );
      return Pull.catchDone(next, () => {
        hasEnded = true;
        const rest = settle();
        return Arr.isReadonlyArrayNonEmpty(rest) ? Effect.succeed(rest) : Cause.done();
      });
    }),
  );
  return { output, rest: settle };
};
