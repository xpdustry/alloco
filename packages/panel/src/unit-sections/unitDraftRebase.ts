import * as Equal from "effect/Equal";

export const rebaseDraft = <Draft extends object>(
  draft: Draft,
  base: Draft,
  latest: Draft,
  words: { readonly [Field in keyof Draft]: string },
) => {
  const conflicts = new Set<string>();
  const merged = { ...latest };
  const fields = Object.keys(words).filter((field): field is Extract<keyof Draft, string> =>
    Object.hasOwn(draft, field),
  );
  for (const field of fields) {
    if (Equal.equals(draft[field], base[field])) continue;
    if (!Equal.equals(latest[field], base[field]) && !Equal.equals(latest[field], draft[field]))
      conflicts.add(words[field]);
    merged[field] = draft[field];
  }
  return { draft: merged, conflicts: [...conflicts] };
};

const conjunction = new Intl.ListFormat("en", { type: "conjunction" });

export const listWords = (words: ReadonlyArray<string>) => conjunction.format(words);

export const rebasedNotice = (name: string, conflicts: ReadonlyArray<string>) => ({
  title: `${name} changed while you were editing`,
  detail:
    conflicts.length === 0
      ? "Your edits are merged with the latest settings. Review them before you save."
      : `Your edits to ${listWords(conflicts)} replace newer values. Review them before you save.`,
});
