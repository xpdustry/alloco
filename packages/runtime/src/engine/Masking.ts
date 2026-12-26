/**
 * Replaces secrets in output with `MARKER`. Only this module makes `MaskedBytes` and `MaskedText`,
 * which is all that logs, consoles and clients accept. `docs/secret-masking.md` has the rules.
 */
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Arr from "effect/Array";
import * as Brand from "effect/Brand";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { Matcher } from "./SecretMatcher.ts";
import * as SecretPatterns from "./SecretPatterns.ts";

const { MARKER } = SecretPatterns;
export const { isMaskable } = SecretPatterns;

export type MaskedBytes = Uint8Array & Brand.Brand<"MaskedBytes">;
export const MaskedText = Schema.String.pipe(Schema.brand("MaskedText"));
export type MaskedText = typeof MaskedText.Type;

/** How long bytes that may begin a secret wait for the bytes after them. */
export const HOLD = "100 millis";
/** The start of a secret this long is masked when its rest does not come in time. */
const TELLING = 4;
const NEWLINE = 10;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MARKER_BYTES = encoder.encode(MARKER);
const NOTHING = new Uint8Array();

const maskedBytes = Brand.nominal<MaskedBytes>();
const maskedText = (text: string) => MaskedText.make(text);

/** A line alloco wrote itself. Never for text that a process printed. */
export const ownText = maskedText;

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

/** One stream of output, such as a process' stdout. */
export interface Masker {
  /** Holds back only the end of `bytes` that may begin a secret. */
  readonly push: (bytes: Uint8Array) => MaskedBytes;
  readonly isHolding: () => boolean;
  /** Shows what waited too long. The rest of a secret that comes later is still masked. */
  readonly settle: () => MaskedBytes;
  readonly flush: () => MaskedBytes;
}

const maskerOf = (matcherNow: () => Matcher): Masker => {
  /** The end of the input that may begin a secret, of which the first `shown` bytes are already out. */
  let held: Uint8Array = NOTHING;
  let shown = 0;
  /** The output ends with a marker, and `held` goes on right after what it stands for. */
  let isMarked = false;

  const run = (bytes: Uint8Array, until: "more" | "late" | "end") => {
    const matcher = matcherNow();
    if (held.length === 0 && matcher.isEmpty) return bytes;
    const text = held.length === 0 ? bytes : Buffer.concat([held, bytes]);
    const { spans, open } = matcher.scan(text);
    const parts: Array<Uint8Array> = [];
    let at = shown;
    const showTo = (end: number) => {
      if (end <= at) return;
      parts.push(text.subarray(at, end));
      at = end;
      isMarked = false;
    };
    const maskTo = (start: number, end: number) => {
      if (end <= at) return;
      showTo(start);
      if (!isMarked) parts.push(MARKER_BYTES);
      isMarked = true;
      at = end;
    };

    const limit = until === "more" ? open : text.length;
    for (const { start, end } of spans) {
      if (start < limit) maskTo(start, end);
    }
    if (until !== "more" && open < text.length) {
      const from = Math.max(open, text.lastIndexOf(NEWLINE) + 1);
      const length = text.length - open;
      const isTelling =
        from < text.length &&
        length >= TELLING &&
        (until === "late" || length * 2 >= matcher.shortestFrom(text, open));
      if (isTelling) maskTo(from, text.length);
    }
    showTo(limit);

    held = until === "end" ? NOTHING : text.slice(open);
    shown = until === "end" ? 0 : Math.max(0, at - open);
    if (until === "end") isMarked = false;
    const [only] = parts;
    return parts.length === 1 && only !== undefined ? only : Buffer.concat(parts);
  };

  return {
    push: (bytes) => maskedBytes(run(bytes, "more")),
    isHolding: () => held.length > shown,
    settle: () => maskedBytes(run(NOTHING, "late")),
    flush: () => maskedBytes(run(NOTHING, "end")),
  };
};

/** The secrets that the output of one container may show. */
export interface Mask {
  readonly masker: () => Masker;
  readonly text: (text: string) => MaskedText;
}

type Secrets = ReadonlyArray<Redacted.Redacted<string>>;

/**
 * Masks `started`, and every value that `current` ever had: after a rotation, the process still
 * has the old one. `current` returns the same array until a secret changes.
 */
export const make = (started: Secrets, current: () => Secrets = () => started): Mask => {
  const known = new Set(Arr.map(started, Redacted.value));
  let matcher = Matcher.of(SecretPatterns.ofAll(known));
  let seen: Secrets = started;

  const matcherNow = () => {
    const now = current();
    if (now === seen) return matcher;
    seen = now;
    const before = known.size;
    for (const secret of now) known.add(Redacted.value(secret));
    if (known.size > before) matcher = Matcher.of(SecretPatterns.ofAll(known));
    return matcher;
  };

  return {
    masker: () => maskerOf(matcherNow),
    text: (text) => {
      if (matcherNow().isEmpty) return maskedText(text);
      const bytes = encoder.encode(text);
      const { spans, open } = matcher.scan(bytes);
      if (spans.length === 0 && open === bytes.length) return maskedText(text);
      const one = maskerOf(matcherNow);
      return maskedText(decoder.decode(Buffer.concat([one.push(bytes), one.flush()])));
    },
  };
};

/** `bytes` through `masker`, which shows held bytes after `HOLD` if nothing follows them. */
export const through = <E, R>(
  bytes: Stream.Stream<Uint8Array, E, R>,
  masker: Masker,
): Stream.Stream<MaskedBytes, E, R> =>
  Stream.transformPull(bytes, (pull, scope) =>
    Effect.sync(() => {
      type Pulled = Effect.Success<typeof pull>;
      type Failed = Effect.Error<typeof pull>;
      let pending: Fiber.Fiber<Pulled, Failed> | undefined;
      let hasEnded = false;

      const ending = Effect.suspend(() => {
        hasEnded = true;
        const rest = masker.flush();
        return rest.length === 0 ? Cause.done() : Effect.succeed(Arr.of(rest));
      });

      const read = Effect.gen(function* () {
        if (!masker.isHolding()) {
          if (pending === undefined) return yield* Effect.asSome(pull);
          const pulled = yield* Fiber.join(pending);
          pending = undefined;
          return Option.some(pulled);
        }
        pending ??= yield* Background.forkIn(scope)(pull);
        const pulled = yield* Effect.timeoutOption(Fiber.join(pending), HOLD);
        if (Option.isSome(pulled)) pending = undefined;
        return pulled;
      });

      const next: Pull.Pull<Arr.NonEmptyReadonlyArray<MaskedBytes>, E> = Effect.suspend(() =>
        hasEnded
          ? Cause.done()
          : read.pipe(
              Effect.flatMap((pulled) => {
                const out = Arr.filter(
                  Option.match(pulled, {
                    onNone: () => [masker.settle()],
                    onSome: Arr.map(masker.push),
                  }),
                  (chunk) => chunk.length > 0,
                );
                return Arr.isReadonlyArrayNonEmpty(out) ? Effect.succeed(out) : next;
              }),
            ),
      );
      return Pull.catchDone(next, () => ending);
    }),
  );
