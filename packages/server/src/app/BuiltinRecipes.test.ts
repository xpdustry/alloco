import * as Logger from "@alloco/core/observability/Logger.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as TestAccess from "#access/TestAccess.ts";
import { world } from "#catalog/TestCatalog.ts";
import { Recipes } from "#recipes/Recipes.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuiltinRecipes from "./BuiltinRecipes.ts";

const yamlOf = (slug: string, name = slug) =>
  `slug: ${slug}\nname: ${name}\nruntime: { image: x, user: { uid: 999, gid: 999 } }\n`;

/** A directory of shipped recipes, by slug. */
const shipping = Effect.fn("shipping")(function* (recipes: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
  for (const [slug, yaml] of Object.entries(recipes)) {
    yield* fs.writeFileString(`${dir}/${slug}.yaml`, yaml);
  }
  return dir;
});

layer(TestStore.platform, { buildPerTest: true })("app/BuiltinRecipes", (it) => {
  it.effect("adds and updates what alloco ships once, never what someone made of it", () =>
    world(({ admin }) =>
      Effect.gen(function* () {
        const recipes = yield* Recipes;
        const all = Effect.map(recipes.list(admin), ({ value }) => value);
        const slugs = ["deleted", "edited", "plain", "putback", "renamed"];
        const earlier = Object.fromEntries(slugs.map((slug) => [slug, yamlOf(slug)]));
        const first = yield* shipping(earlier);
        yield* BuiltinRecipes.seed(first);
        const seeded = new Map((yield* all).map((recipe) => [recipe.slug, recipe]));
        const at = (slug: string) => Effect.fromNullishOr(seeded.get(slug));
        const deleted = yield* at("deleted");
        yield* recipes.delete(admin, deleted.id);
        const mine = yamlOf("edited", "Mine");
        const { id: edited } = yield* at("edited");
        yield* recipes.update(admin, edited, { yaml: mine, revision: 1 });
        const { id: renamed } = yield* at("renamed");
        yield* recipes.update(admin, renamed, { name: "Ours", revision: 1 });
        const { id: putback, latestRevision } = yield* at("putback");
        yield* recipes.update(admin, putback, { yaml: mine, revision: 1 });
        yield* recipes.update(admin, putback, { yaml: latestRevision.yaml, revision: 2 });
        const theirs = yamlOf("later", "Theirs");
        yield* recipes.create(admin, { slug: "later", name: "Theirs", yaml: theirs });

        // A later alloco changes each of them, and ships one under the slug of someone's own.
        const now = (slug: string) => yamlOf(slug, `New ${slug}`);
        const second = yield* shipping(
          Object.fromEntries([...slugs, "added", "later"].map((slug) => [slug, now(slug)])),
        );
        // Every boot seeds: the second must change nothing.
        yield* BuiltinRecipes.seed(second);
        yield* BuiltinRecipes.seed(second);
        const after = (yield* all).map((recipe) => [
          recipe.slug,
          recipe.name,
          recipe.builtIn,
          recipe.latestRevision.number,
          recipe.latestRevision.yaml,
        ]);
        assert.deepStrictEqual(after, [
          ["added", "New added", true, 1, now("added")],
          ["edited", "edited", true, 2, mine],
          ["later", "Theirs", false, 1, theirs],
          ["plain", "New plain", true, 2, now("plain")],
          ["putback", "New putback", true, 4, now("putback")],
          ["renamed", "Ours", true, 2, now("renamed")],
        ]);
        const left = yield* TestAccess.select`
          SELECT count(*) FROM recipe_revision WHERE recipe_id = ${deleted.id}
        `;
        assert.deepStrictEqual(left, [[1]], "a deleted built-in gains no revision");
      }),
    ).pipe(Effect.provide(Logger.silent)),
  );

  it.effect("ships every recipe of the repository, and skips a file that does not parse", () =>
    world(({ admin }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const files = yield* fs.readDirectory(BuiltinRecipes.DEFAULT_DIR);
        const broken = yield* shipping({ broken: "slug: broken\n" });
        yield* BuiltinRecipes.seed(broken);
        yield* BuiltinRecipes.seed(`${broken}/missing`);
        yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
        const { value } = yield* (yield* Recipes).list(admin);
        assert.sameMembers(
          value.map(({ slug }) => `${slug}.yaml`),
          files.filter((file) => file.endsWith(".yaml")),
        );
      }),
    ).pipe(Effect.provide(Logger.silent)),
  );
});
