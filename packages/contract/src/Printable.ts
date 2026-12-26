/**
 * Text from outside alloco (a DNS record, a provider's error), as a terminal can show it without
 * obeying it.
 */

/**
 * Unicode's control (C0, DEL, C1) and format (bidirectional overrides and isolates, zero-width and
 * other invisible marks, tags) characters, its line and paragraph separators, and lone surrogates.
 */
const STEERING = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/**
 * `text` with each character that steers a terminal, reorders the text around it or hides in it
 * spelled `\u{hex}`. Printable text, backslashes included, comes back unchanged, so escaping twice
 * changes nothing more; a spelled-out character and the same sequence published literally read alike.
 */
export const escape = (text: string): string =>
  text.replace(STEERING, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`);

/** `text` on one line: its line breaks become spaces, and `escape` spells out the rest. */
export const line = (text: string): string => escape(text.trim().replace(/\s*[\n\r]\s*/gu, " "));

/** Each line of what a program printed, marked so that none reads as a line of ours. */
export const quoted = (output: string): ReadonlyArray<string> =>
  output
    .split("\n")
    .filter((each) => each.trim() !== "")
    .map((each) => `> ${escape(each.trim())}`);
