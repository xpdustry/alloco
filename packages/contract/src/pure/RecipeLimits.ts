/** What the node reads as one recipe. The panel checks a form edit's YAML against the same limits. */

/** Bytes of YAML, UTF-8 encoded. */
export const MAX_BYTES = 262_144;

/**
 * YAML tokens a new recipe may hold, about 40 times the largest shipped one. Reading costs by the
 * token, not by the byte: at the size limit, short items would hold the node for seconds.
 */
export const MAX_TOKENS = 20_000;
