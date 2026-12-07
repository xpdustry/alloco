/**
 * Reconstructs exact `bigint` byte totals from SQLite split sums (`sum(col >> 20)` whole MiB and
 * `sum(col & 1048575)` remainder bytes) so sums stay within `Number.MAX_SAFE_INTEGER`.
 */
import * as Schema from "effect/Schema";

const MIB = 1_048_576n;

export const SplitSum = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const joinBytes = (wholeMiB: number, restBytes: number) =>
  BigInt(wholeMiB) * MIB + BigInt(restBytes);

export const ceilMiB = (bytes: bigint) => Number((bytes + MIB - 1n) / MIB);

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

export const leftUnder = (budget: number, held: bigint) => {
  const left = BigInt(budget) - held;
  return Number(left < MIN_SAFE ? MIN_SAFE : left);
};

export const freeUnder = (budget: number, held: bigint) => Math.max(0, leftUnder(budget, held));
