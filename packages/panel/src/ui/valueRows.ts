import * as Str from "effect/String";

export const filled = (rows: ReadonlyArray<string>): ReadonlyArray<string> =>
  rows.map((row) => row.trim()).filter(Str.isNonEmpty);

export const splitValues = (text: string) => filled(text.split(/[\s,]+/u));

export const limitText = (noun: string, max: number) => `Up to ${max} ${noun}s.`;

export const rowProblems = (
  rows: ReadonlyArray<string>,
  check: (value: string) => string | null,
  limit?: { readonly noun: string; readonly max: number },
): ReadonlyArray<string | null> => {
  let count = 0;
  return rows.map((row) => {
    const value = row.trim();
    if (Str.isEmpty(value)) return null;
    count += 1;
    return limit !== undefined && count > limit.max
      ? `${limitText(limit.noun, limit.max)} Remove this one.`
      : check(value);
  });
};

export const firstOf = <P>(problems: ReadonlyArray<P | null>): P | null =>
  problems.find((problem) => problem !== null) ?? null;

export const splitLines = (text: string): ReadonlyArray<string> =>
  text.split(/[\r\n]+/u).filter(Str.isNonEmpty);

export interface Pair {
  readonly name: string;
  readonly value: string;
}

export const BLANK_PAIR: Pair = { name: "", value: "" };

export const isBlankPair = ({ name, value }: Pair) =>
  Str.isEmpty(name.trim()) && Str.isEmpty(value.trim());

export interface PairProblem {
  readonly field: keyof Pair;
  readonly message: string;
}

export interface Inserted {
  readonly before: string;
  readonly text: string;
  readonly after: string;
}

export const insertedIn = (old: string, next: string): Inserted => {
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  let end = 0;
  const most = Math.min(old.length, next.length) - start;
  while (end < most && old.at(-1 - end) === next.at(-1 - end)) end++;
  const stop = next.length - end;
  return { before: next.slice(0, start), text: next.slice(start, stop), after: next.slice(stop) };
};

export const pastedPairs = (
  row: Pair,
  { before, text, after }: Inserted,
  split: (text: string) => ReadonlyArray<Pair> | null,
  marks: string,
): ReadonlyArray<Pair> | null => {
  const name = `${before}${after}`.trim();
  const lead = text.trimStart();
  const mark = lead.charAt(0);
  if (Str.isNonEmpty(name) && Str.isNonEmpty(mark) && marks.includes(mark)) {
    const said = lead.slice(1);
    if (Str.isEmpty(said.trim())) return [{ ...row, name }];
    const [first, ...more] = split(`x${mark}${said}`) ?? [];
    return [{ name, value: first?.name === "x" ? first.value : said.trim() }, ...more];
  }
  const pieces = text.length > 1 ? split(text) : null;
  if (pieces === null) return null;
  const [first = BLANK_PAIR, ...more] = pieces;
  if (Str.isNonEmpty(first.name)) return Str.isEmpty(name) ? pieces : [row, ...pieces];
  return Str.isEmpty(row.value.trim()) ? [{ name, value: first.value }, ...more] : [row, ...pieces];
};
