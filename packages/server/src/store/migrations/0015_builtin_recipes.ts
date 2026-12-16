import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";

/**
 * Every YAML alloco has shipped as a built-in recipe since it started seeding them, as
 * `recipe_revision.hash` names it.
 */
const SHIPPED: ReadonlyArray<readonly [string, string]> = [
  ["mindustry", "sha256:9a73b643a249fd2b42e5ebef994ca7eb0f55123790bd48973cc87de2df95e0c9"],
  ["paper", "sha256:3b665f16b307ba5c68858f23a25930cf5a602b1f53b568f1a9af7eb118f28e32"],
  ["paper", "sha256:850bfb6f636f2c976d0b69d64b3c1b2e99b26d798492ca5abb8b49e15f518aa6"],
];

/**
 * A built-in recipe remembers the shipped YAML its latest revision is (`builtin_hash`), so boot
 * can add a revision when alloco ships another and nobody has edited the recipe. Nothing says
 * which recipes were seeded before: one counts only while its one revision is a shipped YAML of
 * its slug. An edited, deleted or look-alike recipe stays `NULL` and is never touched.
 */
export const migration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE recipe ADD COLUMN builtin_hash TEXT`;
  for (const [slug, hash] of SHIPPED) {
    yield* sql`
      UPDATE recipe SET builtin_hash = ${hash}
      WHERE slug = ${slug} AND deleted_at IS NULL
        AND (SELECT count(*) FROM recipe_revision v WHERE v.recipe_id = recipe.id) = 1
        AND (SELECT v.hash FROM recipe_revision v WHERE v.recipe_id = recipe.id) = ${hash}
    `;
  }
});
