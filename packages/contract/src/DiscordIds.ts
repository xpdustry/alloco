/** The user and role IDs a Discord integration pings, checked alike by the node and the panel. */

/**
 * An ID as Discord's "Copy User ID" and "Copy Role ID" give it: 17 to 19 digits. Discord keeps it
 * in 63 bits and refuses a whole message over a larger one, so 19 digits never start with a 9
 * (none will before the 2080s).
 */
export const PATTERN = /^(?:[1-9]\d{16,17}|[1-8]\d{18})$/u;

/** At most this many users, and as many roles. */
export const MAX = 10;

export const isId = (text: string) => PATTERN.test(text);
