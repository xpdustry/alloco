import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as TestAccess from "#access/TestAccess.ts";
import { Recipes } from "#catalog/Recipes.ts";
import { world } from "#catalog/TestCatalog.ts";
import * as Logger from "#observability/Logger.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuiltinRecipes from "./BuiltinRecipes.ts";

const slugsOf = (recipes: ReadonlyArray<{ readonly slug: string }>) =>
  Arr.map(recipes, (recipe) => recipe.slug);

layer(TestStore.platform, { buildPerTest: true })("app/BuiltinRecipes", (it) => {
  it.effect("seeds the shipped recipes once, keeping edits and deletions", () =>
    world(({ admin }) =>
      Effect.gen(function* () {
        const recipes = yield* Recipes;
        yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
        const seeded = yield* recipes.list(admin);
        assert.deepStrictEqual(slugsOf(seeded.value), ["mindustry", "paper"]);
        const [mindustry, paper] = seeded.value;
        if (mindustry === undefined || paper === undefined) return assert.fail("not seeded");
        assert.include(paper.latestRevision.yaml, "sizeGiB: 20");

        const ours = paper.latestRevision.yaml.replace("name: Paper", "name: Our Paper");
        yield* recipes.update(admin, paper.id, {
          name: "Our Paper",
          yaml: ours,
          revision: paper.revision,
        });
        yield* recipes.delete(admin, mindustry.id);
        // A later alloco ships both again, changed: neither the edit nor the deletion moves.
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
        for (const file of ["mindustry.yaml", "paper.yaml"]) {
          const shipped = yield* fs.readFileString(`${BuiltinRecipes.DEFAULT_DIR}/${file}`);
          yield* fs.writeFileString(`${dir}/${file}`, `${shipped}# changed\n`);
        }
        yield* BuiltinRecipes.seed(dir);

        const after = yield* recipes.list(admin);
        assert.deepStrictEqual(slugsOf(after.value), ["paper"]);
        const deleted = yield* TestAccess.select`
          SELECT count(*) FROM recipe_revision WHERE recipe_id = ${mindustry.id}
        `;
        assert.deepStrictEqual(deleted, [[1]], "a deleted built-in gains no revision");
        assert.strictEqual(after.value[0]?.name, "Our Paper");
        assert.strictEqual(after.value[0]?.latestRevision.yaml, ours);
      }),
    ).pipe(Effect.provide(Logger.silent)),
  );

  it.effect("skips files that do not parse, and a directory that is not there", () =>
    world(({ admin }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
        yield* fs.writeFileString(`${dir}/broken.yaml`, "slug: broken\n");
        yield* fs.writeFileString(`${dir}/notes.txt`, "not a recipe");
        yield* BuiltinRecipes.seed(dir);
        yield* BuiltinRecipes.seed(`${dir}/missing`);
        const recipes = yield* Recipes;
        assert.deepStrictEqual((yield* recipes.list(admin)).value, []);
      }),
    ).pipe(Effect.provide(Logger.silent)),
  );
});
