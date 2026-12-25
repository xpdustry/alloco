import type { CommandPaletteItem } from "./CommandPaletteItem.ts";

interface ItemGroup {
  readonly name: CommandPaletteItem["group"];
  readonly items: ReadonlyArray<CommandPaletteItem>;
}

const RANK = {
  exact: 5,
  start: 4,
  word: 3,
  inside: 2,
  elsewhere: 1,
  scattered: 0.5,
  scatteredElsewhere: 0.25,
  none: 0,
};

const isScattered = (word: string, text: string) => {
  let from = 0;
  for (const letter of word) {
    const at = text.indexOf(letter, from);
    if (at < 0) return false;
    from = at + letter.length;
  }
  return true;
};

const rankWord = (word: string, label: string, elsewhere: string) => {
  if (label === word) return RANK.exact;
  const at = label.indexOf(word);
  if (at === 0) return RANK.start;
  if (at > 0) return /[\p{L}\p{N}]/u.test(label.charAt(at - 1)) ? RANK.inside : RANK.word;
  if (elsewhere.includes(word)) return RANK.elsewhere;
  if (word.length < 2) return RANK.none;
  if (isScattered(word, label)) return RANK.scattered;
  return isScattered(word, `${label} ${elsewhere}`) ? RANK.scatteredElsewhere : RANK.none;
};

const rankItem = (words: ReadonlyArray<string>, item: CommandPaletteItem) => {
  const label = item.label.toLowerCase();
  const elsewhere = `${item.group} ${item.detail ?? ""} ${item.keywords ?? ""}`.toLowerCase();
  const ranks = words.map((word) => rankWord(word, label, elsewhere));
  return ranks.includes(RANK.none) ? RANK.none : ranks.reduce((sum, rank) => sum + rank, 0);
};

/** Groups follow their best match, so Enter opens the best match of all. */
export const matchItems = (
  items: ReadonlyArray<CommandPaletteItem>,
  query: string,
): ReadonlyArray<ItemGroup> => {
  const words = query
    .toLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== "");
  const ranked = items
    .map((item) => ({ item, rank: rankItem(words, item) }))
    .filter(({ rank }) => words.length === 0 || rank > RANK.none)
    .toSorted((a, b) => b.rank - a.rank);
  const groups = Map.groupBy(ranked, ({ item }) => item.group);
  return [...groups].map(([name, found]) => ({ name, items: found.map(({ item }) => item) }));
};
