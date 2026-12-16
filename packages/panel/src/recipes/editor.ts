/**
 * Keep the starting revision with the draft. Renames and share group changes can use the
 * latest metadata revision. If newer YAML arrives, block saving until the user reloads it.
 * The pinned revision also protects against a concurrent edit that the panel hasn't seen.
 */
import { RecipeLimits } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { seenIn, type SeenRevision } from "../api/seen.ts";
import { draftOf, edited, isRefusal, set, type Draft, type Obj } from "./draft.ts";

type Recipe = Schemas["Recipe"];
type Summary = Schemas["RecipeRevisionSummary"];

export const RECIPE_WRITE: Schemas["Check"] = { action: "recipe.write", targets: {} };

export const MAX_NAME = 64;
export const MAX_YAML = RecipeLimits.MAX_BYTES;

export type YamlEdit = { readonly base: Recipe; readonly draft: Draft } | null;

export const isBehind = (edit: YamlEdit, fresh: Recipe) =>
  edit !== null && edit.base.latestRevision.number < fresh.latestRevision.number;

/** The draft after a change: none once it is back to the latest YAML and nothing moved under it. */
export const editYaml = (edit: YamlEdit, fresh: Recipe, next: Draft): YamlEdit =>
  next.text === fresh.latestRevision.yaml && !isBehind(edit, fresh)
    ? null
    : { base: edit?.base ?? fresh, draft: next };

export const yamlUpdateOf = (edit: NonNullable<YamlEdit>, fresh: Recipe) => ({
  yaml: edit.draft.text,
  revision: seenIn(
    isBehind(edit, fresh) || fresh.revision < edit.base.revision ? edit.base : fresh,
  ),
});

/** Text typed while a save was in flight stays, as an edit of the revision just saved. */
export const savedEdit = (current: YamlEdit, sent: string, saved: Recipe): YamlEdit =>
  current === null || current.draft.text === sent ? null : { base: saved, draft: current.draft };

export const revertOf = (revision: Schemas["RecipeRevision"], over: SeenRevision) => ({
  yaml: revision.yaml,
  revision: over,
});

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/**
 * The YAML's slug must stay the one the recipe was saved with; a copy takes another. Older CLI
 * imports may already have a YAML slug that differs from the catalogue's, which then stays.
 */
export const slugProblemOf = (slug: unknown, recipe: Recipe) => {
  if (slug === recipe.slug || slug === draftOf(recipe.latestRevision.yaml).root["slug"])
    return null;
  return `This recipe's ID is ${recipe.slug}. Duplicate the recipe to use another.`;
};

/**
 * A copy's text: another ID and name, written as the form writes them. When the form cannot write
 * them, the source's text as it is, and why.
 */
export const copyYamlOf = (source: Recipe) => {
  const yaml = source.latestRevision.yaml;
  const draft = draftOf(yaml);
  if (draft.parseProblem !== null || draft.yamlOnly !== null) {
    return {
      text: yaml,
      problem: `This copy keeps the name and ID of ${source.name}. ${draft.parseProblem?.message ?? draft.yamlOnly}`,
    };
  }
  const copy = edited(draft, [
    set(["slug"], `${source.slug.slice(0, 58)}-copy`),
    set(["name"], `${source.name.slice(0, MAX_NAME - 5)} copy`),
  ]);
  return isRefusal(copy)
    ? { text: yaml, problem: `This copy keeps the name and ID of ${source.name}. ${copy.refused}` }
    : { text: copy.text, problem: null };
};

type Problem = { readonly path: ReadonlyArray<string>; readonly message: string };

const slugProblem = (slug: unknown) =>
  typeof slug === "string" && SLUG.test(slug)
    ? null
    : typeof slug !== "string" || slug === ""
      ? "Fill this in."
      : "Use lowercase letters, digits and dashes, starting with a letter or digit, 63 at most.";

/** The catalogue takes a name of up to 64 characters once its spaces are trimmed. */
const nameProblem = (name: unknown) => {
  if (typeof name !== "string" || name === "") return "Fill this in.";
  if (name.trim() === "") return "Use letters or digits in the name, not only spaces.";
  return name.trim().length > MAX_NAME ? `Keep the name to ${MAX_NAME} characters.` : null;
};

/**
 * The catalogue entry a new recipe makes, read from its YAML, or why it cannot make one. Every
 * reason names its field, so Create never does nothing without saying why.
 */
export const creationOf = (
  root: Obj,
):
  | { readonly entry: { readonly slug: string; readonly name: string } }
  | { readonly problems: ReadonlyArray<Problem> } => {
  const { slug, name } = root;
  const problems = [
    { path: ["slug"], message: slugProblem(slug) },
    { path: ["name"], message: nameProblem(name) },
  ].flatMap(({ path, message }): ReadonlyArray<Problem> =>
    message === null ? [] : [{ path, message }],
  );
  return typeof slug === "string" && typeof name === "string" && problems.length === 0
    ? { entry: { slug, name: name.trim() } }
    : { problems };
};

export const shortHash = (hash: string) => hash.replace(/^sha256:/u, "").slice(0, 12);

export const previousOf = <R extends Summary>(revisions: ReadonlyArray<R>, number: number) =>
  revisions.find((revision) => revision.number < number);

export type CompareTo = "latest" | "previous";

export const baseOf = <R extends Summary>(
  revisions: ReadonlyArray<R>,
  picked: Summary,
  latest: R,
  to: CompareTo,
): R | undefined => (to === "latest" ? latest : previousOf(revisions, picked.number));

export const parseShareGroups = (
  text: string,
): { readonly groups: ReadonlyArray<Schemas["ShareGroup"]> } | { readonly problem: string } => {
  const groups: Array<Schemas["ShareGroup"]> = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "") continue;
    const match = /^([^:]{1,64}?)\s*:\s*(\d{1,10})$/u.exec(line);
    const gid = Number(match?.[2]);
    const name = match?.[1]?.trim() ?? "";
    if (match === null || name === "" || gid < 1 || gid > 2_147_483_647) {
      return { problem: `Line ${index + 1}: use name:gid format with a GID of 1 or higher.` };
    }
    groups.push({ name, gid });
  }
  return { groups };
};

export const shareGroupsText = (groups: ReadonlyArray<Schemas["ShareGroup"]>) =>
  groups.map((group) => `${group.name}:${group.gid}`).join("\n");
