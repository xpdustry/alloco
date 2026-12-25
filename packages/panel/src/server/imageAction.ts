import type { Catalog } from "@alloco/contract";

export type ImageActionKind = "update" | "redeploy";

/** A build does not move, so only a recipe or a registry image can be fetched again. */
export const imageActionOf = (unit: Catalog.Unit): ImageActionKind | null => {
  const process = unit.config?.process ?? null;
  if (process === null) return null;
  if (unit.recipeId !== null) return "update";
  return process.buildId === null ? "redeploy" : null;
};

export const shortDigest = (digest: string) => {
  const bare = digest.slice(digest.lastIndexOf("@") + 1);
  const [algorithm, hash = bare] = bare.split(":");
  return hash.length > 16 ? `${algorithm}:${hash.slice(0, 12)}…${hash.slice(-4)}` : bare;
};
