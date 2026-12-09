/**
 * A TypeID's suffix: a UUIDv7 in lowercase Crockford base32, 26 digits holding 2 zero pad bits and
 * 128 UUID bits, so its first 10 digits are exactly the 48-bit millisecond timestamp.
 */
export const SUFFIX_PATTERN = "[0-7][0-9a-hjkmnp-tv-z]{25}";
