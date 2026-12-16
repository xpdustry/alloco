/**
 * Short IDs in scrambled order, as a counter-backed minter will make them: run the suite with
 * `ALLOCO_TEST_IDS=short` to find code that reads time or order from an ID, or its length.
 */
import * as Effect from "effect/Effect";

import * as Ids from "./Ids.ts";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const digits = (value: number, length: number) =>
  Array.from({ length }, (_, index) => ALPHABET.charAt(Math.floor(value / 32 ** index) % 32))
    .reverse()
    .join("");

// ES2025 lib omits Web Crypto's global typing.
declare const crypto: { getRandomValues<T extends Uint32Array<ArrayBuffer>>(array: T): T };

// One counter for every prefix, from a random start: workers running side by side, each with a
// counter of its own, rarely repeat an ID.
let next = (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 2 ** 30;

/** 6 to 12 digits: an odd multiplier scrambles 30 bits one to one, so no two counts collide. */
export const shortSuffix = (count: number) => {
  const length = 6 + (count % 7);
  const scrambled = (Math.imul(count, 0x9e3779b1) >>> 0) % 2 ** 30;
  const extra = (Math.imul(count, 0x85ebca6b) >>> 0) % 32 ** (length - 6);
  return digits(extra, length - 6) + digits(scrambled, 6);
};

/** From here on, `Ids.make` mints short IDs; `TestIdsSetup.ts` calls it before each test file. */
export const useShortIds = () =>
  Ids.mintSuffixesWith(Effect.sync(() => shortSuffix(next++ % 2 ** 30)));
