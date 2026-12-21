/**
 * "Save as recipe" on a server. The node drafts it for someone who may read the server's
 * configuration (`power.read` on the server and `config.read` on its scope, as in
 * `RecipeDrafts.draftOf`), and only someone who may write recipes (`node.recipes`) can save it.
 */
import { useCapability, type Capability } from "../api/capabilities.ts";
import { allOf } from "../org/gates.ts";
import { RECIPE_WRITE } from "./editor.ts";

export const useSaveAsRecipe = (unit: string): Capability =>
  allOf([
    useCapability(RECIPE_WRITE),
    useCapability({ action: "power.read", targets: { unit } }),
    useCapability({ action: "config.read", targets: { scope: `unit:${unit}` } }),
  ]);
