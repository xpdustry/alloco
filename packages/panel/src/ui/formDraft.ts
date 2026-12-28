import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { listWords } from "./format.ts";
import { type CodedProblem, isStale } from "./problem.ts";

const FormNotice = Schema.Struct({ title: Schema.String, detail: Schema.String });
export type FormNotice = typeof FormNotice.Type;

/** What someone typed, over the saved value it started from. */
export interface Held<Saved, Draft> {
  readonly base: Saved;
  readonly draft: Draft;
  /** What to say about a change that someone else saved meanwhile. */
  readonly notice: FormNotice | null;
}

export const heldOf = <Saved, Draft>(
  saved: Schema.Codec<Saved, unknown>,
  draft: Schema.Codec<Draft, unknown>,
) => Schema.Struct({ base: saved, draft, notice: Schema.NullOr(FormNotice) });

export type FieldWords<Draft> = { readonly [Field in keyof Draft]: string };

export const rebaseDraft = <Draft extends object>(
  draft: Draft,
  base: Draft,
  latest: Draft,
  words: FieldWords<Draft>,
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

export const rebasedNotice = (name: string, conflicts: ReadonlyArray<string>): FormNotice => ({
  title: `${name} changed while you were editing`,
  detail:
    conflicts.length === 0
      ? "Your edits are merged with the latest settings. Review them before you save."
      : `Your edits to ${listWords(conflicts)} replace newer values. Review them before you save.`,
});

/**
 * Keeps what someone typed on top of the latest saved value, field by field. A field they did not
 * touch follows the saved value.
 */
export const follow = <Saved, Draft extends object>(
  held: Held<Saved, Draft>,
  live: Saved,
  form: {
    readonly name: string;
    readonly seed: (saved: Saved) => Draft;
    readonly words: FieldWords<Draft>;
    /** For a change that the fields cannot show, such as that of a secret. */
    readonly moved?: ((live: Saved, base: Saved) => FormNotice | null) | undefined;
  },
): Held<Saved, Draft> => {
  const from = form.seed(held.base);
  const to = form.seed(live);
  const typed = !Equal.equals(held.draft, from);
  const moved = typed ? (form.moved?.(live, held.base) ?? null) : null;
  if (Equal.equals(from, to)) return { ...held, base: live, notice: moved ?? held.notice };
  const { draft, conflicts } = rebaseDraft(held.draft, from, to, form.words);
  return {
    base: live,
    draft,
    notice: Equal.equals(draft, to) ? null : (moved ?? rebasedNotice(form.name, conflicts)),
  };
};

/** A stale save no longer matters once the form is over a newer value, which the next save uses. */
export const openProblem = <Saved, P extends CodedProblem>(
  problem: P | null,
  refused: Saved,
  base: Saved,
) => (problem !== null && isStale(problem) && !Equal.equals(refused, base) ? null : problem);
