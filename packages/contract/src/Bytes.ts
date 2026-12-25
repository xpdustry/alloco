/**
 * Binary byte-size constants and formatting (powers of 1024: KiB, MiB, GiB, TiB).
 * Zero imports so the panel can bundle this without the Effect runtime.
 */

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const GiB = 1024 * MiB;
export const TiB = 1024 * GiB;

/**
 * Largest file the node reads or saves whole: what the panel edits as text. It pages through a
 * larger one read-only, by range.
 */
export const WHOLE_FILE_MAX = 8 * MiB;

/** Volume and build quotas allow one inode per 16 KiB, with a minimum of 1024. */
export const inodeCapOf = (capBytes: number) => Math.max(1024, Math.floor(capBytes / (16 * KiB)));

/** Largest whole MiB value whose byte count stays within `Number.MAX_SAFE_INTEGER`. */
export const MAX_MIB = Math.floor(Number.MAX_SAFE_INTEGER / MiB);

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] as const;

/**
 * `format(536_870_912)` → `"512 MiB"`, `format(1_610_612_736)` → `"1.5 GiB"`.
 * Keeps up to `digits` decimals and drops trailing zeros.
 */
export const format = (bytes: number, digits = 1): string => {
  if (!Number.isFinite(bytes)) {
    return "–";
  }
  const sign = bytes < 0 ? "-" : "";
  let value = Math.abs(bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 ? String(Math.round(value)) : String(Number(value.toFixed(digits)));
  return `${sign}${shown} ${UNITS[unit] ?? "B"}`;
};
