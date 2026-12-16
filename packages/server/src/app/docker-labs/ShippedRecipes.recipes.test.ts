/**
 * End-to-end check of shipped `recipes/*.yaml` against live upstreams (`pnpm test:recipes`).
 * Runs weekly and on demand, never on PRs, so upstream outages do not block merges.
 */
import { Backups, Catalog, type Ids } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

import { as, jsonText } from "#api/TestHttp.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import * as RecipeRunner from "#recipe-core/RecipeRunner.ts";
import * as Parser from "#recipe-format/Parser.ts";
import * as TestStore from "#store/TestStore.ts";

import * as BuiltinRecipes from "../BuiltinRecipes.ts";
import * as TestNode from "../TestNode.ts";
import * as Lab from "./Lab.ts";

const GiB = 1024 * 1024 * 1024;

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

interface RecipeSpec {
  readonly slug: string;
  /** Required variables only so recipe defaults (e.g. `MC_VERSION`) are tested as shipped. */
  readonly values: Readonly<Record<string, string>>;
  readonly command: string;
  readonly answer: string;
}

const RECIPES: ReadonlyArray<RecipeSpec> = [
  {
    slug: "paper",
    values: { ACCEPT_EULA: "true" },
    command: "list",
    answer: "players online",
  },
  {
    slug: "mindustry",
    values: {},
    command: "version",
    answer: "Version: Mindustry",
  },
];

const shipped = Effect.fn("Recipes.shipped")(function* (slug: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const yaml = yield* fs.readFileString(path.join(BuiltinRecipes.DEFAULT_DIR, `${slug}.yaml`));
  const parsed = Parser.parse(yaml);
  if (Result.isFailure(parsed)) {
    return yield* Effect.die(`recipes/${slug}.yaml: ${Arr.join(parsed.failure.issues, "; ")}`);
  }
  return parsed.success.recipe;
});

const seededRevision = Effect.fn("Recipes.seededRevision")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  slug: string,
) {
  const listed = yield* scene
    .send("/v1/recipes", { cookie: scene.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.RecipeList)(sent.json)));
  const found = Arr.findFirst(listed.recipes, (recipe) => recipe.slug === slug);
  if (found._tag === "None") {
    const slugs = Arr.join(
      Arr.map(listed.recipes, (recipe) => recipe.slug),
      ", ",
    );
    return yield* Effect.die(`the seeder left no ${slug} recipe, only: ${slugs}`);
  }
  return found.value.latestRevision.id;
});

const consoleMark = Effect.fn("Recipes.consoleMark")(function* (unitId: Ids.UnitId) {
  const broker = yield* ConsoleBroker;
  const page = yield* broker.readAfter(unitId, undefined, 1);
  return page.lastSeq;
});

const ready = Effect.fn("Recipes.ready")(function* (
  unitId: Ids.UnitId,
  recipe: Recipe,
  afterSeq: number,
) {
  const broker = yield* ConsoleBroker;
  const line = yield* RecipeRunner.awaitReadiness(broker, unitId, recipe.readiness, { afterSeq });
  assert.isTrue(line._tag === "Some", `${recipe.slug} declares a readiness line`);
});

const observed = (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  unitId: Ids.UnitId,
  state: Catalog.Unit["observedState"],
) =>
  Lab.eventually(
    Lab.unitNow(scene, unitId).pipe(
      Effect.filterOrElse(
        (unit) => unit.observedState === state,
        (unit) => NotYet.make({ detail: `${String(unit.observedState)}, not ${String(state)}` }),
      ),
    ),
    { within: "2 minutes", every: "1 second" },
  );

/** Verifies `lifecycle.save`'s command and `doneLine` precede the first stop command. */
const savedThenStopped = Effect.fn("Recipes.savedThenStopped")(function* (
  unitId: Ids.UnitId,
  recipe: Recipe,
  afterSeq: number,
) {
  const { save, stop } = recipe.lifecycle;
  if (save === undefined) return yield* Effect.die(`${recipe.slug} declares no save`);
  const broker = yield* ConsoleBroker;
  const page = yield* broker.readAfter(unitId, afterSeq, 5000);
  assert.isFalse(page.truncated, "the console kept every line since the mark");
  const lines = page.lines;
  const sent = (command: string, from: number) =>
    Arr.findFirstIndex(
      lines,
      (line, index) => index > from && line.stream === "stdin" && Str.trim(line.text) === command,
    );
  const saveAt = sent(save.command, -1);
  assert.isTrue(saveAt._tag === "Some", `${recipe.slug}: "${save.command}" was sent`);
  if (saveAt._tag === "None") return;
  const doneAt = Arr.findFirstIndex(
    lines,
    (line, index) =>
      index > saveAt.value && line.stream !== "stdin" && Str.includes(save.doneLine)(line.text),
  );
  assert.isTrue(doneAt._tag === "Some", `${recipe.slug}: "${save.doneLine}" answered the save`);
  if (doneAt._tag === "None") return;
  const [first] = stop;
  if (first === undefined) return;
  assert.isTrue(
    sent(first, doneAt.value)._tag === "Some",
    `${recipe.slug}: "${first}" was sent once the save was confirmed`,
  );
});

const backedUp = Effect.fn("Recipes.backedUp")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie">,
  volumeId: Ids.VolumeId,
) {
  const sent = yield* scene.send(`/v1/volumes/${volumeId}/backups`, {
    method: "POST",
    cookie: scene.cookie,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 202, body);
  const { operationId } = yield* TestNode.decodeAccepted(sent.json);
  return yield* TestNode.done(operationId);
});

const backupOf = Effect.fn("Recipes.backupOf")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie" | "project">,
  volumeId: Ids.VolumeId,
) {
  const listed = yield* scene
    .send(`/v1/projects/${scene.project.id}/backups`, { cookie: scene.cookie })
    .pipe(Effect.flatMap((sent) => as(Backups.BackupList)(sent.json)));
  const mine = Arr.filter(
    listed.backups,
    (backup) => backup.volume.id === volumeId && backup.kind === "manual",
  );
  assert.lengthOf(mine, 1, "one manual backup of the volume");
  const [backup] = mine;
  if (backup === undefined) return yield* Effect.die("no manual backup");
  assert.strictEqual(backup.state, "done");
  assert.isAbove(backup.sizeBytes ?? 0, 0);
  return backup.id;
});

const runRecipe = (spec: RecipeSpec) =>
  Lab.live(() =>
    Effect.gen(function* () {
      const recipe = yield* shipped(spec.slug);
      yield* BuiltinRecipes.seed(BuiltinRecipes.DEFAULT_DIR);
      const scene = yield* TestNode.signedIn(`recipe-${spec.slug}`);
      const revision = yield* seededRevision(scene, spec.slug);
      yield* Lab.imageId(recipe.runtime.image);

      const created = yield* TestNode.created(scene, {
        name: spec.slug,
        kind: "game",
        recipeRevisionId: revision,
        values: spec.values,
        mounts: Arr.map(recipe.volumes, (volume) => ({
          create: { name: `${spec.slug}-${volume.name}`, capBytes: 4 * GiB },
          target: volume.target,
        })),
        start: true,
      });
      const unitId = created.id;
      const [mount] = created.config?.mounts ?? [];
      if (mount === undefined) return yield* Effect.die("the server mounts no volume");
      const broker = yield* ConsoleBroker;
      const attached = yield* broker.awaitAttached(unitId, 60_000);
      assert.isTrue(attached, "the console attached");
      yield* ready(unitId, recipe, 0);
      yield* observed(scene, unitId, "running");
      yield* Effect.logInfo(`recipe: ${spec.slug} ready`);

      const said = yield* Lab.ask(unitId, spec.command, spec.answer);
      assert.include(said, spec.answer);

      const beforeBackup = yield* consoleMark(unitId);
      yield* backedUp(scene, mount.volumeId);
      yield* savedThenStopped(unitId, recipe, beforeBackup);
      yield* ready(unitId, recipe, beforeBackup);
      yield* observed(scene, unitId, "running");
      const backupId = yield* backupOf(scene, mount.volumeId);
      yield* Effect.logInfo(`recipe: ${spec.slug} backed up`);

      const beforeRestore = yield* consoleMark(unitId);
      const restoring = yield* TestNode.restoreOf(scene, backupId);
      yield* TestNode.done(restoring);
      yield* savedThenStopped(unitId, recipe, beforeRestore);
      yield* ready(unitId, recipe, beforeRestore);
      yield* observed(scene, unitId, "running");
      const again = yield* Lab.ask(unitId, spec.command, spec.answer);
      assert.include(again, spec.answer);
      yield* Effect.logInfo(`recipe: ${spec.slug} restored`);

      const beforeStop = yield* consoleMark(unitId);
      yield* TestNode.powered(scene, unitId, "stop");
      yield* observed(scene, unitId, "stopped");
      yield* savedThenStopped(unitId, recipe, beforeStop);
      yield* Lab.noLockOrderViolations;
    }),
  );

layer(TestStore.platform, { excludeTestServices: true })("Shipped recipes", (it) => {
  it.effect.each(RECIPES)(
    "$slug installs, starts, answers, backs up, restores and stops",
    runRecipe,
  );
});
