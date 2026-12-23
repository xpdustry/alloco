import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Str from "effect/String";

import * as TestAccess from "#access/TestAccess.ts";
import { bootstrapped } from "#access/TestAccess.ts";
import { Recipes } from "#catalog/Recipes.ts";
import { world, zone } from "#catalog/TestCatalog.ts";
import * as Crypto from "#crypto/Crypto.ts";
import * as Logger from "#observability/Logger.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuiltinRecipes from "./BuiltinRecipes.ts";

/** The built-in recipes v2026.12.6 shipped, kept as they were: today's files may move on. */
const RELEASED = NodeURL.fileURLToPath(new URL("fixtures/v2026.12.6", import.meta.url));

const slugsOf = (recipes: ReadonlyArray<{ readonly slug: string }>) =>
  Arr.map(recipes, (recipe) => recipe.slug);

/** Every recipe in `recipes/`, by slug. */
const SHIPPED = [
  "mariadb",
  "mindustry",
  "palworld",
  "paper",
  "postgresql",
  "satisfactory",
  "terraria",
  "uptime-kuma",
  "valkey",
  "velocity",
];

const THEIRS = `slug: postgresql
name: Our database
kind: app
runtime: { image: "postgres:16", user: { uid: 999, gid: 999 } }
volumes: [{ name: data, target: /var/lib/postgresql/data }]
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

  it.effect(
    "gives a node from v2026.12.6 the new recipes once, beside its own under their slugs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* TestStore.dataDir;
        // v2026.12.6 ran migrations 1 to 12 and had seeded Paper and Mindustry, as it shipped them.
        yield* TestStore.builtThrough(directory, 12);
        const paper = yield* fs.readFileString(`${RELEASED}/paper.yaml`);
        const mindustry = yield* fs.readFileString(`${RELEASED}/mindustry.yaml`);
        const shipped = yield* fs.readFileString(`${BuiltinRecipes.DEFAULT_DIR}/paper.yaml`);
        const edited = mindustry.replace("memoryMiB: 1024", "memoryMiB: 2048");
        const hash = (yaml: string) => `sha256:${Crypto.sha256Hex(yaml)}`;
        const rows: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
          ["paper", "Paper", [paper]],
          ["mindustry", "Mindustry", [mindustry, edited]],
          // Someone saved their own PostgreSQL before alloco shipped one.
          ["postgresql", "Our database", [THEIRS]],
        ];
        const db = new NodeSqlite.DatabaseSync(TestStore.databaseFile(directory));
        for (const [index, [slug, name, revisions]] of rows.entries()) {
          const id = `rcp_${String(index).padStart(26, "0")}`;
          db.prepare(
            `INSERT INTO recipe (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)`,
          ).run(id, slug, name);
          for (const [at, yaml] of revisions.entries()) {
            db.prepare(
              `INSERT INTO recipe_revision (id, recipe_id, number, yaml, hash, created_at)
             VALUES (?, ?, ?, ?, ?, 1)`,
            ).run(`rcv_${index}${String(at).padStart(25, "0")}`, id, at + 1, yaml, hash(yaml));
          }
        }
        db.close();

        yield* TestStore.boot(zone(directory, {}))(
          Effect.gen(function* () {
            const { admin } = yield* bootstrapped;
            // Every boot seeds: the second must change nothing.
            yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
            yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
            const listed = (yield* (yield* Recipes).list(admin)).value;
            assert.deepStrictEqual(slugsOf(listed), SHIPPED, "one recipe per slug");
            const seen = Arr.map(listed, (recipe) => ({
              slug: recipe.slug,
              name: recipe.name,
              builtIn: recipe.builtIn,
              revision: recipe.latestRevision.number,
            }));
            const fresh = (slug: string, name: string) => ({
              slug,
              name,
              builtIn: true,
              revision: 1,
            });
            assert.deepStrictEqual(seen, [
              fresh("mariadb", "MariaDB"),
              { slug: "mindustry", name: "Mindustry", builtIn: false, revision: 2 },
              fresh("palworld", "Palworld"),
              // Unedited: brought up to today's Paper once it differs from the released one.
              { ...fresh("paper", "Paper"), revision: paper === shipped ? 1 : 2 },
              { slug: "postgresql", name: "Our database", builtIn: false, revision: 1 },
              fresh("satisfactory", "Satisfactory"),
              fresh("terraria", "Terraria"),
              fresh("uptime-kuma", "Uptime Kuma"),
              fresh("valkey", "Valkey"),
              fresh("velocity", "Velocity"),
            ]);
            const ours = Arr.findFirst(listed, (recipe) => recipe.slug === "postgresql");
            assert.strictEqual(Option.getOrUndefined(ours)?.latestRevision.yaml, THEIRS);
            const theirs = Arr.findFirst(listed, (recipe) => recipe.slug === "mindustry");
            assert.strictEqual(Option.getOrUndefined(theirs)?.latestRevision.yaml, edited);
          }),
        );
      }).pipe(Effect.provide(Logger.silent)),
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
