/** The rows of a list being typed (`ValueList`): what they hold, and what is wrong with each. */

/** What the rows hold: trimmed, an empty one ignored. */
export const filled = (rows: ReadonlyArray<string>): ReadonlyArray<string> =>
  rows.map((row) => row.trim()).filter((row) => row !== "");

/** Values pasted together, split at commas, spaces and new lines. */
export const splitValues = (text: string): ReadonlyArray<string> => filled(text.split(/[\s,]+/u));

/** For values that may hold commas or spaces themselves: one per line, each as it is. */
export const splitLines = (text: string): ReadonlyArray<string> =>
  text.split(/[\r\n]+/u).filter((line) => line !== "");

/** "resolver" and 4 read "Up to 4 resolvers." */
export const limitText = (noun: string, max: number) => `Up to ${max} ${noun}s.`;

/** The problem of each row, in its place. A paste can go past `max`: the rows over it say so. */
export const rowProblems = (
  rows: ReadonlyArray<string>,
  check: (value: string) => string | null,
  limit?: { readonly noun: string; readonly max: number },
): ReadonlyArray<string | null> => {
  let count = 0;
  return rows.map((row) => {
    const value = row.trim();
    if (value === "") return null;
    count += 1;
    return limit !== undefined && count > limit.max
      ? `${limitText(limit.noun, limit.max)} Remove this one.`
      : check(value);
  });
};

/** The first problem in a list, which holds its form back. */
export const firstOf = <P>(problems: ReadonlyArray<P | null>): P | null =>
  problems.find((problem) => problem !== null) ?? null;

/** A row of two values, such as a header's name and what it is set to. */
export interface Pair {
  readonly name: string;
  readonly value: string;
}

export const BLANK_PAIR: Pair = { name: "", value: "" };

export const isBlankPair = (pair: Pair) => pair.name.trim() === "" && pair.value.trim() === "";

export interface PairProblem {
  readonly field: keyof Pair;
  readonly message: string;
}

/** The text of an input something is pasted into: `before` and `after` stay around it. */
export interface Pasted {
  readonly before: string;
  readonly text: string;
  readonly after: string;
}

/** What was put into `old` to make `next`, however it got there. */
export const insertedIn = (old: string, next: string): Pasted => {
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  let end = 0;
  const most = Math.min(old.length, next.length) - start;
  while (end < most && old.at(-1 - end) === next.at(-1 - end)) end++;
  const stop = next.length - end;
  return { before: next.slice(0, start), text: next.slice(start, stop), after: next.slice(stop) };
};

/**
 * The rows that text put into a pair's name makes of its row, or `null` when it is only a name. A
 * name is in plain sight and a value can be a secret, so the text is read by itself, never joined to
 * the name around it: `split` gives what cannot be a name as a value. One of the `marks` after a name
 * ends it, and what follows is its value.
 */
export const pastedPairs = (
  row: Pair,
  { before, text, after }: Pasted,
  split: (text: string) => ReadonlyArray<Pair> | null,
  marks: string,
): ReadonlyArray<Pair> | null => {
  const name = (before + after).trim();
  const [mark = "", ...rest] = text.trimStart();
  if (name !== "" && mark !== "" && marks.includes(mark)) {
    const said = rest.join("");
    if (said.trim() === "") return [{ ...row, name }];
    // Read behind a name of one letter, then given its own back, which may not be a valid one.
    const [first, ...more] = split(`x${mark}${said}`) ?? [];
    return [{ name, value: first?.name === "x" ? first.value : said.trim() }, ...more];
  }
  const pieces = text.length > 1 ? split(text) : null;
  if (pieces === null) return null;
  const [first = BLANK_PAIR, ...more] = pieces;
  if (first.name !== "") return name === "" ? pieces : [row, ...pieces];
  // A value alone is this name's, unless it has one.
  return row.value.trim() === "" ? [{ name, value: first.value }, ...more] : [row, ...pieces];
};
