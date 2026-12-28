import * as Logger from "@alloco/core/observability/Logger.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as TestAccess from "#access/TestAccess.ts";
import { world } from "#catalog/TestCatalog.ts";
import { Recipes } from "#recipes/RecipeService.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuiltinRecipes from "./BuiltinRecipes.ts";

const slugsOf = (recipes: ReadonlyArray<{ readonly slug: string }>) =>
  Arr.map(recipes, (recipe) => recipe.slug);

/** Every recipe in `recipes/`, by slug. */
const SHIPPED = [
  "caddy",
  "grafana",
  "loki",
  "mariadb",
  "mindustry",
  "palworld",
  "paper",
  "postgresql",
  "rustfs",
  "satisfactory",
  "terraria",
  "uptime-kuma",
  "valkey",
  "velocity",
];

/** Someone's own recipe, saved under a slug alloco ships only later. */
const THEIRS = `slug: postgresql
name: Our database
kind: app
runtime: { image: "postgres:16", user: { uid: 999, gid: 999 } }
`;

const MINE = `slug: mine
name: Mine
kind: app
runtime: { image: "postgres:17", user: { uid: 999, gid: 999 } }
`;

layer(TestStore.platform, { buildPerTest: true })("app/BuiltinRecipes", (it) => {
  it.effect("seeds the shipped recipes once, keeping edits and deletions", () =>
    world(({ admin }) =>
      Effect.gen(function* () {
        const recipes = yield* Recipes;
        yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
        const seeded = yield* recipes.list(admin);
        assert.deepStrictEqual(slugsOf(seeded.value), SHIPPED);
        assert.isTrue(
          Arr.every(seeded.value, (recipe) => recipe.builtIn),
          "each shipped recipe says so",
        );
        const mindustry = Arr.findFirst(seeded.value, (recipe) => recipe.slug === "mindustry");
        const paper = Arr.findFirst(seeded.value, (recipe) => recipe.slug === "paper");
        if (mindustry._tag === "None" || paper._tag === "None") return assert.fail("not seeded");
        assert.include(paper.value.latestRevision.yaml, "sizeGiB: 20");

        const ours = paper.value.latestRevision.yaml.replace("name: Paper", "name: Our Paper");
        const edited = yield* recipes.update(admin, paper.value.id, {
          name: "Our Paper",
          yaml: ours,
          revision: paper.value.revision,
        });
        assert.isTrue(edited.builtIn, "an edited built-in was still shipped");
        yield* recipes.delete(admin, mindustry.value.id);
        const saved = yield* recipes.create(admin, { slug: "mine", name: "Mine", yaml: MINE });
        assert.isFalse(saved.builtIn, "a saved recipe was not shipped");
        // Renamed only, and edited then put back as shipped: neither stops shipped updates.
        const shippedOf = (slug: string) =>
          Option.getOrThrow(Arr.findFirst(seeded.value, (recipe) => recipe.slug === slug));
        const valkey = shippedOf("valkey");
        yield* recipes.update(admin, valkey.id, { name: "Our Valkey", revision: valkey.revision });
        const velocity = shippedOf("velocity");
        const shippedYaml = velocity.latestRevision.yaml;
        const changed = yield* recipes.update(admin, velocity.id, {
          yaml: `${shippedYaml}# mine\n`,
          revision: velocity.revision,
        });
        yield* recipes.update(admin, velocity.id, {
          yaml: shippedYaml,
          revision: changed.revision,
        });
        // A later alloco ships them again, changed: neither the edit nor the deletion moves.
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
        for (const file of ["mindustry.yaml", "paper.yaml", "valkey.yaml", "velocity.yaml"]) {
          const shipped = yield* fs.readFileString(`${BuiltinRecipes.DEFAULT_DIR}/${file}`);
          yield* fs.writeFileString(`${dir}/${file}`, `${shipped}# changed\n`);
        }
        yield* BuiltinRecipes.seed(dir);

        const after = yield* recipes.list(admin);
        assert.deepStrictEqual(
          slugsOf(after.value),
          Arr.sort([...Arr.filter(SHIPPED, (slug) => slug !== "mindustry"), "mine"], Str.Order),
        );
        const deleted = yield* TestAccess.select`
          SELECT count(*) FROM recipe_revision WHERE recipe_id = ${mindustry.value.id}
        `;
        assert.deepStrictEqual(deleted, [[1]], "a deleted built-in gains no revision");
        const kept = Arr.findFirst(after.value, (recipe) => recipe.slug === "paper");
        assert.strictEqual(Option.getOrUndefined(kept)?.name, "Our Paper");
        assert.strictEqual(Option.getOrUndefined(kept)?.latestRevision.yaml, ours);
        const updated = (slug: string) =>
          Option.getOrUndefined(Arr.findFirst(after.value, (recipe) => recipe.slug === slug));
        assert.include(updated("valkey")?.latestRevision.yaml, "# changed", "a rename alone");
        assert.strictEqual(updated("valkey")?.name, "Our Valkey");
        assert.include(updated("velocity")?.latestRevision.yaml, "# changed", "an edit put back");
      }),
    ).pipe(Effect.provide(Logger.silent)),
  );

  it.effect("brings a node's older built-ins up once, beside its own under their slugs", () =>
    world(({ admin }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const recipes = yield* Recipes;
        // An earlier alloco shipped only Paper and Mindustry, as they were then.
        const earlier = yield* fs.makeTempDirectoryScoped({ prefix: "alloco-recipes-" });
        const shipped = (file: string) =>
          fs.readFileString(`${BuiltinRecipes.DEFAULT_DIR}/${file}`);
        for (const file of ["mindustry.yaml", "paper.yaml"]) {
          yield* fs.writeFileString(`${earlier}/${file}`, `${yield* shipped(file)}# earlier\n`);
        }
        yield* BuiltinRecipes.seed(earlier);
        const old = (yield* recipes.list(admin)).value;
        const mindustry = Option.getOrThrow(
          Arr.findFirst(old, (recipe) => recipe.slug === "mindustry"),
        );
        const edited = mindustry.latestRevision.yaml.replace("# earlier", "# ours");
        yield* recipes.update(admin, mindustry.id, { yaml: edited, revision: mindustry.revision });
        yield* recipes.create(admin, { slug: "postgresql", name: "Our database", yaml: THEIRS });

        // Every boot seeds: the second must change nothing.
        yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
        yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);

        const listed = (yield* recipes.list(admin)).value;
        assert.deepStrictEqual(slugsOf(listed), SHIPPED, "one recipe per slug");
        const seen = Arr.map(listed, (recipe) => ({
          slug: recipe.slug,
          builtIn: recipe.builtIn,
          revision: recipe.latestRevision.number,
          yaml: recipe.latestRevision.yaml,
        }));
        const fresh = yield* Effect.forEach(
          SHIPPED.filter((slug) => !["mindustry", "paper", "postgresql"].includes(slug)),
          (slug) =>
            Effect.map(shipped(`${slug}.yaml`), (yaml) => ({
              slug,
              builtIn: true,
              revision: 1,
              yaml,
            })),
          { concurrency: 1 },
        );
        const expected = [
          ...fresh,
          // Edited: left as it was edited.
          { slug: "mindustry", builtIn: true, revision: 2, yaml: edited },
          // Unedited: brought up to today's file, once.
          { slug: "paper", builtIn: true, revision: 2, yaml: yield* shipped("paper.yaml") },
          // Their own: kept, and not made built-in.
          { slug: "postgresql", builtIn: false, revision: 1, yaml: THEIRS },
        ];
        assert.deepStrictEqual(
          seen,
          Arr.sortWith(expected, (each) => each.slug, Str.Order),
        );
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
