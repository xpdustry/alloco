/**
 * Pins recipe YAML edits to their starting revision. Metadata-only changes (rename, share groups)
 * rebase transparently; newer YAML marks the edit stale so Save sends the pinned revision and
 * triggers 409.
 */
import { isScalar, parseDocument } from "yaml";

import type { Schemas } from "../api/client.ts";
import { seenIn, type SeenRevision } from "../api/seen.ts";

type Recipe = Schemas["Recipe"];
type Summary = Schemas["RecipeRevisionSummary"];

export const RECIPE_WRITE: Schemas["Check"] = { action: "recipe.write", targets: {} };

export const MAX_NAME = 64;
export const MAX_YAML = 262_144;

export type YamlEdit = { readonly base: Recipe; readonly yaml: string } | null;

export const isBehind = (edit: YamlEdit, fresh: Recipe) =>
  edit !== null && edit.base.latestRevision.number < fresh.latestRevision.number;

export const yamlOf = (edit: YamlEdit, fresh: Recipe) => edit?.yaml ?? fresh.latestRevision.yaml;

export const editYaml = (edit: YamlEdit, fresh: Recipe, next: string): YamlEdit =>
  next === fresh.latestRevision.yaml && !isBehind(edit, fresh)
    ? null
    : { base: edit?.base ?? fresh, yaml: next };

export const yamlUpdateOf = (edit: NonNullable<YamlEdit>, fresh: Recipe) => ({
  yaml: edit.yaml,
  revision: seenIn(
    isBehind(edit, fresh) || fresh.revision < edit.base.revision ? edit.base : fresh,
  ),
});

export const savedEdit = (current: YamlEdit, sent: string, saved: Recipe): YamlEdit =>
  current === null || current.yaml === sent ? null : { base: saved, yaml: current.yaml };

export const revertOf = (revision: Schemas["RecipeRevision"], over: SeenRevision) => ({
  yaml: revision.yaml,
  revision: over,
});

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/** Check the envelope in the browser. The node still validates the recipe schema on save. */
const readYaml = (yaml: string) => {
  if (yaml.trim() === "") return "Recipe YAML cannot be empty.";
  if (new TextEncoder().encode(yaml).length > MAX_YAML)
    return "Recipe YAML must be 256 KiB or smaller.";
  try {
    const doc = parseDocument(yaml, { uniqueKeys: true, prettyErrors: true });
    const [issue] = doc.errors;
    if (issue?.code === "MULTIPLE_DOCS") return "Use a single YAML document per recipe.";
    if (issue?.code === "TAB_AS_INDENT" && issue.linePos)
      return `Line ${issue.linePos[0].line} uses a tab for indentation. YAML requires spaces.`;
    if (issue) return issue.message.split("\n")[0]?.replace(/:$/u, ".") ?? "Invalid YAML.";
    return doc;
  } catch {
    return "Could not read the YAML.";
  }
};

export const yamlProblemOf = (yaml: string, recipe?: Recipe) => {
  const result = readYaml(yaml);
  if (typeof result === "string") return result;
  if (recipe && result.get("slug") !== recipe.slug) {
    // Older CLI imports may already have different catalogue and YAML slugs.
    const original = readYaml(recipe.latestRevision.yaml);
    if (typeof original !== "string" && result.get("slug") !== original.get("slug"))
      return `This recipe’s slug is ${recipe.slug}. Duplicate the recipe to use another slug.`;
  }
  return null;
};

/** Seed the two top-level scalars without reformatting comments, scripts or line endings.
 * Leave unusual block scalars or anchors untouched so the author can edit them explicitly. */
export const copyYamlOf = (source: Recipe) => {
  const yaml = source.latestRevision.yaml;
  const parsed = readYaml(yaml);
  if (typeof parsed === "string") return yaml;
  const replacements = [
    { field: "slug", text: `${source.slug.slice(0, 58)}-copy` },
    { field: "name", text: JSON.stringify(`${source.name.slice(0, MAX_NAME - 5)} copy`) },
  ].flatMap(({ field, text }) => {
    const node = parsed.get(field, true);
    if (
      !isScalar(node) ||
      !node.range ||
      node.anchor ||
      node.type === "BLOCK_FOLDED" ||
      node.type === "BLOCK_LITERAL"
    )
      return [];
    const [from, to] = node.range;
    return [{ from, to, text }];
  });
  return replacements
    .toSorted((a, b) => b.from - a.from)
    .reduce((result, part) => result.slice(0, part.from) + part.text + result.slice(part.to), yaml);
};

export const creationOf = (yaml: string, sourceSlug?: string) => {
  const parsed = readYaml(yaml);
  if (typeof parsed === "string") return parsed;
  const slug = parsed.get("slug");
  const name = parsed.get("name");
  if (typeof slug !== "string" || !SLUG.test(slug))
    return "Set slug to 1–63 lowercase letters, numbers or hyphens, starting with a letter or number.";
  if (slug === sourceSlug) return "Choose a new slug in the YAML for this copy.";
  if (typeof name !== "string" || !name.trim() || name.trim().length > MAX_NAME)
    return "Set name to a display name of up to 64 characters.";
  return { slug, name: name.trim(), yaml };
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
