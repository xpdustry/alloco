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

describe("ShortIds", () => {
  it("keeps issued IDs stable across the change from 32-bit to wide arithmetic", () => {
    // At the end of width six, plain floating-point multiplication loses low bits.
    for (const [counter, suffix] of [
      [0, "3r3xb5"],
      [1, "3zv0vc"],
      [SIX - 1, "b104t1"],
      [SIX, "dtzpt97"],
      [ShortIds.MAX_COUNTER, "rxsg6cj3t70"],
    ] as const) {
      assert.strictEqual(ShortIds.suffixOf(counter, SALT), suffix);
      assert.strictEqual(ShortIds.counterOf(suffix, SALT), counter);
    }
  });

  it("reads back every counter it mints, in every width", () => {
    for (const [index, min] of BASES.entries()) {
      const max = (BASES[index + 1] ?? ShortIds.MAX_COUNTER + 1) - 1;
      FastCheck.assert(
        FastCheck.property(
          FastCheck.integer({ min, max }),
          FastCheck.bigInt({ min: 0n, max: (1n << 64n) - 1n }),
          (counter, salt) => {
            const suffix = ShortIds.suffixOf(counter, salt);
            assert.lengthOf(suffix, 6 + index);
            assert.match(suffix, /^[0-9a-hjkmnp-tv-z]+$/u);
            assert.strictEqual(ShortIds.counterOf(suffix, salt), counter);
          },
        ),
        {
          examples: [
            [min, SALT],
            [max, SALT],
          ],
          numRuns: 500,
        },
      );
    }
    assert.throws(() => ShortIds.suffixOf(0.5, SALT));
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

  it("does not read a counter from a long ID or a malformed one", () => {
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
    assert.notStrictEqual(ShortIds.suffixOf(0, SALT), ShortIds.suffixOf(0, other));
  });
});
