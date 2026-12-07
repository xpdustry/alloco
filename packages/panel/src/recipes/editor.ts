/**
 * Pins recipe YAML edits to their starting revision. Metadata-only changes (rename, share groups)
 * rebase transparently; newer YAML marks the edit stale so Save sends the pinned revision and
 * triggers 409.
 */
import type { Schemas } from "../api/client.ts";
import { seenIn, type SeenRevision } from "../api/seen.ts";

type Recipe = Schemas["Recipe"];
type Summary = Schemas["RecipeRevisionSummary"];

export const RECIPE_WRITE: Schemas["Check"] = { action: "recipe.write", targets: {} };

export const MAX_NAME = 64;
const MAX_YAML = 262_144;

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

export const yamlProblemOf = (yaml: string): string | null => {
  if (yaml.trim() === "") return "Recipe YAML cannot be empty.";
  if (yaml.length > MAX_YAML) return "Recipe YAML must be 256 KiB or smaller.";
  const tabbed = yaml.split("\n").findIndex((line) => /^ *\t/u.test(line));
  return tabbed === -1
    ? null
    : `Line ${tabbed + 1} uses a tab for indentation. YAML requires spaces.`;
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
