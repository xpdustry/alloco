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
 * The rows a paste into a pair's name makes of its row, or `null` when it is only a name to paste.
 * `split` gives a part it cannot name an empty name, and its text as the value: a name is in plain
 * sight and a value can be a secret, so what may be one goes to the value.
 */
export const pastedPairs = (
  row: Pair,
  { before, text, after }: Pasted,
  split: (text: string) => ReadonlyArray<Pair> | null,
): ReadonlyArray<Pair> | null => {
  const whole = split(before + text + after);
  if (whole === null || whole[0]?.name !== "") return whole;
  const pieces = split(text) ?? [{ name: "", value: text.trim() }];
  const [first = BLANK_PAIR, ...rest] = pieces;
  // The row keeps the value it has, and its name.
  return row.value.trim() === ""
    ? [{ ...first, name: first.name || before + after }, ...rest]
    : [row, ...pieces];
};
