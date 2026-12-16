import * as FastCheck from "fast-check";
import { assert, describe, it } from "vitest";

import * as ShortIds from "./ShortIds.ts";

// SHA-256("ins_01m9xmrxykek4smfwnvtyfd85d"), first 8 bytes.
const SALT = ShortIds.saltOf(Uint8Array.from([0x46, 0x6c, 0xa1, 0x9c, 0x50, 0x45, 0x8c, 0x96]));

const SIX = 2 ** 30;
/** The first counter value of widths 6 to 11, the last one minted. */
const BASES = [
  0,
  SIX,
  SIX + 2 ** 35,
  SIX + 2 ** 35 + 2 ** 40,
  SIX + 2 ** 35 + 2 ** 40 + 2 ** 45,
  SIX + 2 ** 35 + 2 ** 40 + 2 ** 45 + 2 ** 50,
];

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Width 6 in BigInt, exact at any size: what `Math.imul` must agree with. */
const exact30 = (counter: number, salt: number) => {
  const mask = (1n << 30n) - 1n;
  let x = (BigInt(counter) + BigInt(salt)) & mask;
  x = (x * BigInt(0x2c1b3c6d | 1) + BigInt(0x1b56c4e9)) & mask;
  x ^= x >> 15n;
  x = (x * BigInt(0x297a2d39 | 1)) & mask;
  return Array.from({ length: 6 }, (_, index) =>
    ALPHABET.charAt(Number((x >> BigInt(5 * (5 - index))) & 31n)),
  ).join("");
};

const salt30 = Number(SALT >> 32n) & (SIX - 1);

describe("ShortIds", () => {
  it("mints what scratch/ids/scramble.mjs mints for an installation", () => {
    assert.deepStrictEqual(
      Array.from({ length: 10 }, (_, counter) => ShortIds.suffixOf(counter, SALT)),
      [
        "3r3xb5",
        "3zv0vc",
        "4ky84t",
        "yzfybf",
        "26r353",
        "swf09e",
        "dzjj8w",
        "ba4mgx",
        "vg26z9",
        "8hywn8",
      ],
    );
  });

  it("multiplies in 32 bits: a plain `*` passes 2^53, drops low bits and repeats IDs", () => {
    FastCheck.assert(
      FastCheck.property(FastCheck.integer({ min: 0, max: SIX - 1 }), (counter) => {
        assert.strictEqual(ShortIds.suffixOf(counter, SALT), exact30(counter, salt30));
      }),
      { numRuns: 20_000 },
    );
    // (2^30 - 1) * A is past 2^53: in float math its low bits, the ones kept, are gone.
    const product = (SIX - 1) * (0x2c1b3c6d | 1);
    assert.isAbove(product, Number.MAX_SAFE_INTEGER);
    assert.notStrictEqual(BigInt(product), BigInt(SIX - 1) * BigInt(0x2c1b3c6d | 1));
  });

  it("reads back every counter it mints, in every width", () => {
    FastCheck.assert(
      FastCheck.property(
        FastCheck.integer({ min: 0, max: BASES.length - 1 }),
        FastCheck.double({ min: 0, max: 1, noNaN: true }),
        FastCheck.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
        (index, at, salt) => {
          const from = BASES[index] ?? 0;
          const to = (BASES[index + 1] ?? ShortIds.MAX_COUNTER + 1) - 1;
          const counter = Math.min(to, from + Math.floor(at * (to - from)));
          const suffix = ShortIds.suffixOf(counter, salt);
          assert.lengthOf(suffix, 6 + index);
          assert.match(suffix, /^[0-9a-hjkmnp-tv-z]+$/u);
          assert.strictEqual(ShortIds.counterOf(suffix, salt), counter);
        },
      ),
      { numRuns: 20_000 },
    );
  });

  it("grows to 7 digits at 2^30, 8 at 2^30 + 2^35, and so on, without minting a billion", () => {
    for (const [index, base] of BASES.entries()) {
      if (index > 0) {
        assert.lengthOf(ShortIds.suffixOf(base - 1, SALT), 5 + index);
        assert.strictEqual(ShortIds.counterOf(ShortIds.suffixOf(base - 1, SALT), SALT), base - 1);
      }
      assert.lengthOf(ShortIds.suffixOf(base, SALT), 6 + index);
      assert.strictEqual(ShortIds.counterOf(ShortIds.suffixOf(base, SALT), SALT), base);
    }
    assert.lengthOf(ShortIds.suffixOf(ShortIds.MAX_COUNTER, SALT), 11);
    assert.throws(() => ShortIds.suffixOf(ShortIds.MAX_COUNTER + 1, SALT));
    assert.throws(() => ShortIds.suffixOf(-1, SALT));
  });

  it("pads with zeros: every string of a width is some counter's", () => {
    for (const suffix of ["000000", "0000000", "zzzzzz", "00000000", "0000000001"]) {
      const counter = ShortIds.counterOf(suffix, SALT);
      assert.isDefined(counter, suffix);
      assert.strictEqual(ShortIds.suffixOf(counter ?? -1, SALT), suffix);
    }
  });

  it("reads no counter from a long ID or a stranger", () => {
    for (const suffix of [
      "01h455vb4pex5vsknk084sn02q",
      "k7m4t",
      "K7M4T9",
      "k7m4ti",
      "0123456789abc",
      // Twelve digits read as an ID (`IdSuffix`) but lie past what the counter can reach.
      "000000000000",
    ]) {
      assert.isUndefined(ShortIds.counterOf(suffix, SALT), suffix);
    }
  });

  it("mints a different sequence for another installation", () => {
    const other = ShortIds.saltOf(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
    const ours = Array.from({ length: 64 }, (_, counter) => ShortIds.suffixOf(counter, SALT));
    const theirs = Array.from({ length: 64 }, (_, counter) => ShortIds.suffixOf(counter, other));
    assert.notDeepEqual(ours, theirs);
  });
});
