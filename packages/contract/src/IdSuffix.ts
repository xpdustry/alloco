/**
 * A long TypeID suffix: a UUIDv7 in lowercase Crockford base32, 26 digits holding 2 zero pad bits
 * and 128 UUID bits.
 */
export const LONG_SUFFIX_PATTERN = "[0-7][0-9a-hjkmnp-tv-z]{25}";

/** A short suffix: 6 to 12 lowercase Crockford digits, which say nothing of when or in what order. */
const SHORT_SUFFIX_PATTERN = "[0-9a-hjkmnp-tv-z]{6,12}";

/** What follows an entity ID's `_`: long, or short. Rows keep the IDs they were made with. */
export const SUFFIX_PATTERN = `(?:${LONG_SUFFIX_PATTERN}|${SHORT_SUFFIX_PATTERN})`;

/**
 * Panel links use a long ID's last 10 digits, 50 random bits away from its timestamp and sequence,
 * and a short ID's whole suffix.
 */
const LINK_LENGTH = 10;
export const LINK_PATTERN = SHORT_SUFFIX_PATTERN;

const LONG_ID = new RegExp(`_${LONG_SUFFIX_PATTERN}$`, "u");

/** An ID's panel link code. */
export const linkCodeOf = (id: string) =>
  LONG_ID.test(id) ? id.slice(-LINK_LENGTH) : id.slice(id.lastIndexOf("_") + 1);
