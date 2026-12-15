import { Bytes } from "@alloco/contract/pure";

import type { Schemas } from "../api/client.ts";
import { EMPTY } from "../projects/newServerDraft.ts";
import { recipeProfileOf, type RecipeProfile } from "../projects/recipeFacts.ts";

type Revision = Schemas["RecipeRevision"];

// The catalogue and New server search the same immutable revisions as the user types.
const profiles = new WeakMap<Revision, RecipeProfile>();
export const profileOf = (revision: Revision) => {
  const cached = profiles.get(revision);
  if (cached !== undefined) return cached;
  const profile = recipeProfileOf(revision.yaml);
  profiles.set(revision, profile);
  return profile;
};

export const matchesRecipe = (
  recipe: Pick<Schemas["Recipe"], "name" | "slug" | "latestRevision">,
  query: string,
) => {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const info = profileOf(recipe.latestRevision);
  return [recipe.name, recipe.slug, info.description, info.version, info.image].some((value) =>
    value?.toLowerCase().includes(needle),
  );
};

export const resourcesOf = (profile: RecipeProfile) => {
  const cores =
    profile.limits.cpuMillis === null ? Number(EMPTY.cores) : profile.limits.cpuMillis / 1000;
  return {
    cpu: `${cores} ${cores === 1 ? "core" : "cores"}`,
    memory: Bytes.format((profile.limits.memoryMiB ?? Number(EMPTY.memoryGiB) * 1024) * Bytes.MiB),
    processes: String(profile.limits.pidsLimit ?? EMPTY.processes),
    disk: Bytes.format(
      profile.volumes.reduce((sum, volume) => sum + volume.sizeGiB, 0) * Bytes.GiB,
    ),
  };
};
