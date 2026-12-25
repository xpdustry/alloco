import { type Catalog, RecipeLimits } from "@alloco/contract";

import type { RecipeProblemAt } from "./recipeSchema.ts";
import { type Draft, draftOf, edited, isRefusal, type Obj, set } from "./recipeText.ts";

const MAX_NAME = 64;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

export const slugProblemOf = (slug: unknown, allowed: ReadonlyArray<string>) =>
  typeof slug === "string" && allowed.includes(slug)
    ? null
    : `This recipe's ID is ${allowed[0] ?? ""}. Duplicate the recipe to use another.`;

export const copyYamlOf = ({
  slug,
  name,
  latestRevision: { yaml },
}: Pick<Catalog.Recipe, "slug" | "name" | "latestRevision">) => {
  const draft = draftOf(yaml);
  const kept = `This copy keeps the name and ID of ${name}.`;
  if (draft.parseProblem !== null || draft.yamlOnly !== null)
    return { text: yaml, problem: `${kept} ${draft.parseProblem?.message ?? draft.yamlOnly}` };
  const copy = edited(draft, [
    set(["slug"], `${slug.slice(0, 58)}-copy`),
    set(["name"], `${name.slice(0, MAX_NAME - 5)} copy`),
  ]);
  return isRefusal(copy)
    ? { text: yaml, problem: `${kept} ${copy.refused}` }
    : { text: copy.text, problem: null };
};

const slugProblem = (slug: unknown) => {
  if (typeof slug !== "string" || slug === "") return "Fill this in.";
  return SLUG.test(slug)
    ? null
    : "Use lowercase letters, digits and dashes, starting with a letter or digit, 63 at most.";
};

const nameProblem = (name: unknown) => {
  if (typeof name !== "string" || name === "") return "Fill this in.";
  if (name.trim() === "") return "Use letters or digits in the name, not only spaces.";
  return name.trim().length > MAX_NAME ? `Keep the name to ${MAX_NAME} characters.` : null;
};

export const creationProblemsOf = ({ slug, name }: Obj): ReadonlyArray<RecipeProblemAt> =>
  [
    { path: ["slug"], message: slugProblem(slug) },
    { path: ["name"], message: nameProblem(name) },
  ].flatMap(({ path, message }) => (message === null ? [] : [{ path, message }]));

export const documentProblemsOf = (draft: Draft): ReadonlyArray<RecipeProblemAt> => {
  if (draft.parseProblem !== null) return [{ path: [], message: draft.parseProblem.message }];
  if (draft.text.trim() === "") return [{ path: [], message: "Write the recipe, or open a file." }];
  return new TextEncoder().encode(draft.text).length > RecipeLimits.MAX_BYTES
    ? [{ path: [], message: "Keep the recipe to 256 KiB." }]
    : [];
};

/** A new name in the YAML renames the recipe only while the two agreed before. */
export const renamedTo = (before: string, after: string, catalogued: string) => {
  const was = draftOf(before).root["name"];
  const now = draftOf(after).root["name"];
  if (typeof now !== "string" || now === was || was !== catalogued) return null;
  const name = now.trim();
  return name === "" || name.length > MAX_NAME ? null : name;
};
