/**
 * A TypeID's suffix: a UUIDv7 in lowercase Crockford base32, 26 digits holding 2 zero pad bits and
 * 128 UUID bits, so its first 10 digits are exactly the 48-bit millisecond timestamp.
 */
export const SUFFIX_PATTERN = "[0-7][0-9a-hjkmnp-tv-z]{25}";

/** Panel links use the last 50 random bits, away from the timestamp and sequence. */
export const LINK_LENGTH = 10;
export const LINK_PATTERN = `[0-9a-hjkmnp-tv-z]{${LINK_LENGTH}}`;
