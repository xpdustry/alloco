import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** Parses the engine's RFC3339Nano timestamps to bigint nanoseconds without losing sub-millisecond precision. */
export const nanos = (iso: string | null): bigint | null => {
  if (iso === null || iso.startsWith("0001-")) return null;
  const parts = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u.exec(iso);
  if (parts === null) return null;
  const second = DateTime.make(`${parts[1]}${parts[3]}`);
  if (Option.isNone(second)) return null;
  return (
    BigInt(DateTime.toEpochMillis(second.value)) * 1_000_000n +
    BigInt((parts[2] ?? "").padEnd(9, "0"))
  );
};
