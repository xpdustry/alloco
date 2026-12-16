/**
 * Short IDs: one node counter, scrambled one to one into 6 lowercase Crockford digits, then 7 past
 * 2^30, 8 past the next 2^35, up to 11. Reversible, so the node can find how far its counter went
 * from IDs it sees outside its database. Scrambled for looks, not secrecy: an ID is no secret.
 *
 * FROZEN once a release mints with them: changing a constant, the salt or the widths below makes
 * the counter repeat IDs it already handed out.
 */

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const MIN_WIDTH = 6;
/** 11: the highest counter a JavaScript number keeps exactly lies in it. Readers take 12 too. */
const MAX_WIDTH = 11;

// Width 6, in 32-bit integers: `Math.imul` keeps the product's low bits, which a plain `*` loses
// past 2^53, repeating IDs.
const MASK = 0x3fffffff;
const A = 0x2c1b3c6d | 1;
const C = 0x1b56c4e9 & MASK;
const B = 0x297a2d39 | 1;

// Widths 7 to 11, in BigInt: 35 to 55 bits, past what bit operators hold.
const WIDE_A = 0x9e3779b97f4a7c15n;
const WIDE_B = 0xbf58476d1ce4e5b9n;
const WIDE_C = 0x94d049bb133111ebn;

/** How many counter values a width holds: 2^(5 * width). */
const sizeOf = (width: number) => 2 ** (5 * width);

/** The first counter value of each width. */
const BASES = Array.from({ length: MAX_WIDTH + 1 }, (_, width) => {
  let base = 0;
  for (let below = MIN_WIDTH; below < width; below++) base += sizeOf(below);
  return base;
});

/** The highest counter value a JavaScript number keeps exactly: deep in width 11. */
export const MAX_COUNTER = Number.MAX_SAFE_INTEGER;

/**
 * Per-installation salt: the first 8 bytes of SHA-256 of the `ins_` ID, big-endian. Each width
 * adds the low `5 * width` bits of its first `ceil(5 * width / 8)` bytes to the counter: width 6
 * takes the low 30 bits of the first 4 bytes.
 */
export type Salt = bigint;

export const saltOf = (bytes: Uint8Array): Salt => {
  let salt = 0n;
  for (let index = 0; index < 8; index++) salt = (salt << 8n) | BigInt(bytes[index] ?? 0);
  return salt;
};

const saltBits = (salt: Salt, bits: number) => {
  const bytes = Math.ceil(bits / 8);
  return (salt >> BigInt(64 - 8 * bytes)) & ((1n << BigInt(bits)) - 1n);
};

const inverse32 = (odd: number) => {
  let result = 1;
  for (let step = 0; step < 6; step++) result = Math.imul(result, 2 - Math.imul(odd, result));
  return result;
};

const inverseWide = (odd: bigint, mask: bigint) => {
  let result = 1n;
  for (let step = 0; step < 7; step++) result = (result * (2n - odd * result)) & mask;
  return result;
};

const IA = inverse32(A);
const IB = inverse32(B);

const scramble30 = (offset: number, salt: number) => {
  let x = (offset + salt) & MASK;
  x = (Math.imul(x, A) + C) & MASK;
  x ^= x >>> 15;
  return Math.imul(x, B) & MASK;
};

const unscramble30 = (value: number, salt: number) => {
  let x = Math.imul(value, IB) & MASK;
  x ^= x >>> 15;
  x = Math.imul(x - C, IA) & MASK;
  return (x - salt) & MASK;
};

const wideConstants = (bits: number) => {
  const mask = (1n << BigInt(bits)) - 1n;
  const a = (WIDE_A & mask) | 1n;
  const b = (WIDE_B & mask) | 1n;
  return {
    mask,
    shift: BigInt(Math.floor(bits / 2)),
    a,
    b,
    c: WIDE_C & mask,
    ia: inverseWide(a, mask),
    ib: inverseWide(b, mask),
  };
};

const WIDE = Array.from({ length: MAX_WIDTH + 1 }, (_, width) =>
  width > MIN_WIDTH ? wideConstants(5 * width) : undefined,
);

const scrambleWide = (width: number, offset: bigint, salt: bigint) => {
  const k = WIDE[width];
  if (k === undefined) throw new Error(`no width ${width}`);
  let x = (offset + salt) & k.mask;
  x = (x * k.a + k.c) & k.mask;
  x ^= x >> k.shift;
  return (x * k.b) & k.mask;
};

const unscrambleWide = (width: number, value: bigint, salt: bigint) => {
  const k = WIDE[width];
  if (k === undefined) throw new Error(`no width ${width}`);
  let x = (value * k.ib) & k.mask;
  // Undoes `x ^= x >> s` for any `s`: xor in every further shift until none is left.
  let undone = x;
  for (let shift = k.shift; shift < BigInt(5 * width); shift += k.shift) undone ^= x >> shift;
  x = ((undone - k.c) * k.ia) & k.mask;
  return (x - salt) & k.mask;
};

const widthOf = (counter: number) => {
  let width = MIN_WIDTH;
  while (width < MAX_WIDTH && counter >= (BASES[width + 1] ?? Infinity)) width++;
  return width;
};

const digits = (value: bigint, width: number) => {
  let text = "";
  let rest = value;
  for (let index = 0; index < width; index++) {
    text = ALPHABET.charAt(Number(rest & 31n)) + text;
    rest >>= 5n;
  }
  return text;
};

/** The suffix counter value `counter` mints for the installation of `salt`. */
export const suffixOf = (counter: number, salt: Salt): string => {
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new RangeError(`the ID counter cannot reach ${counter}`);
  }
  if (counter < sizeOf(MIN_WIDTH)) {
    return digits(BigInt(scramble30(counter, Number(saltBits(salt, 30)))), MIN_WIDTH);
  }
  const width = widthOf(counter);
  const offset = BigInt(counter - (BASES[width] ?? 0));
  return digits(scrambleWide(width, offset, saltBits(salt, 5 * width)), width);
};

/**
 * The counter value that minted `suffix` for the installation of `salt`, or `undefined` for a
 * long ID or anything not 6 to 11 Crockford digits. Another installation's short ID gives a value
 * too, one unrelated to ours: only the caller can tell them apart.
 */
export const counterOf = (suffix: string, salt: Salt): number | undefined => {
  const width = suffix.length;
  if (width < MIN_WIDTH || width > MAX_WIDTH) return undefined;
  let value = 0n;
  for (const digit of suffix) {
    const index = ALPHABET.indexOf(digit);
    if (index < 0) return undefined;
    value = (value << 5n) | BigInt(index);
  }
  if (width === MIN_WIDTH) return unscramble30(Number(value), Number(saltBits(salt, 30)));
  const counter =
    (BASES[width] ?? 0) + Number(unscrambleWide(width, value, saltBits(salt, 5 * width)));
  return Number.isSafeInteger(counter) ? counter : undefined;
};
