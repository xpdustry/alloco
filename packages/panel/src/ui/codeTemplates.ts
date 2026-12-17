/** What a managed file's text means to the node: see `storage/Templates.ts`. */

export const TEMPLATE_HINT =
  "Alloco replaces {{NAME}} with its value before each start. Write \\{{NAME}} to keep it literal.";

/**
 * Backslashes only count right before `{{`: a pair is one literal backslash, an odd one left over
 * makes the braces literal. Braces that open no name are skipped whole, as the node refuses them.
 */
const OPENING = /(?<!\\)(?:\\\\)*(?:\\\{\{|\{\{(?:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}|\{*))/gu;

export interface Placeholder {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

/** The `{{NAME}}` placeholders the node fills in, without the backslashes before them. */
export const placeholdersOf = (text: string): ReadonlyArray<Placeholder> =>
  [...text.matchAll(OPENING)].flatMap((match) => {
    const name = match[1];
    if (name === undefined) return [];
    return [
      {
        name,
        from: match.index + match[0].indexOf("{{"),
        to: match.index + match[0].length,
      },
    ];
  });
