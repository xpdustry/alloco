/**
 * Variable value escaping between wire and storage. `${{` is reserved syntax, so unescaped
 * occurrences are rejected. A doubled dollar escapes it (`$${{x.Y}}` represents literal `${{x.Y}}`),
 * and N dollars before `{{` represent N - 1 dollars (for N >= 2). Dollars not followed by `{{`
 * are unchanged. Storage and containers hold the literal value; the API reads and writes the
 * escaped form so round-trips stay idempotent. Zero imports so the panel can bundle this directly.
 */

/** Shared error message for values containing an unescaped `${{`. */
export const RESERVED_REFUSAL = "${{ is reserved. Use $${{ to enter it as text.";

const BEFORE_BRACES = /\$+(?=\{\{)/gu;
const OPENER = /(?<!\$)\$\{\{/u;

/** Returns whether a wire-format value contains an unescaped `${{`. */
export const isReserved = (written: string): boolean => OPENER.test(written);

/** Escapes a stored value for the wire by adding one `$` to each run of `$` before `{{`. */
export const escape = (stored: string): string => stored.replace(BEFORE_BRACES, (run) => `$${run}`);

/**
 * Unescapes a wire value for storage by removing one `$` from each run before `{{`,
 * or returns `undefined` if it contains an unescaped `${{`.
 */
export const unescape = (written: string): string | undefined =>
  isReserved(written) ? undefined : written.replace(BEFORE_BRACES, (run) => run.slice(1));
