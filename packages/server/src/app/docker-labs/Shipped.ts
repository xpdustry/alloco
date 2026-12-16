/**
 * Helpers for the labs that run shipped `recipes/*.yaml` against live upstreams
 * (`pnpm test:recipes`): the recipe as shipped, its seeded revision, and what a server made from it
 * answers.
 */
import { Catalog, type Ids, Runtime } from "@alloco/contract";
import type { Recipe } from "@alloco/contract/recipe-format";
import { assert } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { as, jsonText } from "#api/TestHttp.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Parser from "#recipe-format/Parser.ts";

import * as BuiltinRecipes from "../BuiltinRecipes.ts";
import * as TestNode from "../TestNode.ts";
import * as Lab from "./Lab.ts";

type Scene = Pick<TestNode.Node, "send" | "cookie">;

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

/** `recipes/<slug>.yaml`, parsed as the node parses it. */
export const shipped = Effect.fn("Shipped.shipped")(function* (slug: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const yaml = yield* fs.readFileString(path.join(BuiltinRecipes.DEFAULT_DIR, `${slug}.yaml`));
  const parsed = Parser.parse(yaml);
  if (Result.isFailure(parsed)) {
    return yield* Effect.die(`recipes/${slug}.yaml: ${Arr.join(parsed.failure.issues, "; ")}`);
  }
  return parsed.success.recipe;
});

/** The latest revision of the recipe the node seeded as `slug`. */
export const seededRevision = Effect.fn("Shipped.seededRevision")(function* (
  scene: Scene,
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
  assert.isTrue(found.value.builtIn, `${slug} is marked as shipped`);
  return found.value.latestRevision.id;
});

/** The unit once `check` holds of it, within `within`. */
const until = (
  scene: Scene,
  unitId: Ids.UnitId,
  check: (unit: Catalog.Unit) => boolean,
  what: string,
  within: "5 minutes" | "15 minutes" = "5 minutes",
) =>
  Lab.eventually(
    Lab.unitNow(scene, unitId).pipe(
      Effect.filterOrElse(check, (unit) =>
        NotYet.make({
          detail: `${what}: ${String(unit.observedState)}, ready ${unit.runtime.ready}`,
        }),
      ),
    ),
    { within, every: "2 seconds" },
  );

export const ready = (scene: Scene, unitId: Ids.UnitId, within?: "15 minutes") =>
  until(scene, unitId, (unit) => unit.runtime.ready, "ready", within);

const stopped = (scene: Scene, unitId: Ids.UnitId) =>
  until(scene, unitId, (unit) => unit.observedState === "stopped", "stopped");

/** A secret of the unit, in the clear. */
export const revealed = Effect.fn("Shipped.revealed")(function* (
  scene: Scene,
  unitId: Ids.UnitId,
  key: string,
) {
  const sent = yield* scene.send(`/v1/units/${unitId}/variables/${key}/reveal`, {
    method: "POST",
    cookie: scene.cookie,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 200, body);
  return (yield* as(Catalog.RevealedSecret)(sent.json)).value;
});

/** Backs `volumeId` up by hand, waiting for it to finish. */
export const backedUp = Effect.fn("Shipped.backedUp")(function* (
  scene: Scene,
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

/**
 * Creates a server as `TestNode.created` does, and prints the output of the steps that failed when
 * its setup does not finish: what an upstream such as Steam said is all a weekly run leaves.
 */
export const created = Effect.fn("Shipped.created")(function* (
  scene: Pick<TestNode.Node, "send" | "cookie" | "project">,
  json: unknown,
) {
  const sent = yield* scene.send(`/v1/projects/${scene.project.id}/units`, {
    method: "POST",
    cookie: scene.cookie,
    json,
  });
  const body = yield* jsonText(sent.json);
  assert.strictEqual(sent.status, 201, body);
  const change = yield* as(Catalog.UnitChange)(sent.json);
  if (change.operationId !== null) {
    const ended = yield* (yield* OperationRunner).awaitOperation(change.operationId);
    if (ended.state !== "done") {
      const log = yield* scene
        .send(`/v1/operations/${change.operationId}/log`, { cookie: scene.cookie })
        .pipe(Effect.flatMap((read) => as(Runtime.OperationLog)(read.json)));
      for (const entry of log.entries) {
        if (entry.exitCode === 0) continue;
        yield* Console.log(`${entry.tag} exited ${entry.exitCode}:\n${entry.output.slice(-4000)}`);
      }
      assert.strictEqual(ended.state, "done", ended.error ?? "");
    }
  }
  return yield* TestNode.unitOf(scene, change.unit.id);
});

/** Runs the recipe's `phase` steps on the unit, waiting for the operation. */
export const ranRecipe = Effect.fn("Shipped.ranRecipe")(function* (
  scene: Scene,
  unitId: Ids.UnitId,
  phase: "update" | "reinstall",
) {
  const operationId = yield* TestNode.recipeRun(scene, unitId, phase);
  return yield* TestNode.done(operationId);
});

/**
 * The server's output since it was made, its exit code, and whether it stopped by itself, once
 * alloco stopped it.
 */
export const stoppedRun = Effect.fn("Shipped.stoppedRun")(function* (
  scene: Scene,
  unitId: Ids.UnitId,
) {
  const container = yield* Lab.serverOf(unitId);
  yield* TestNode.powered(scene, unitId, "stop");
  yield* stopped(scene, unitId);
  const logs = yield* Lab.docker(["logs", container]);
  const state = yield* Lab.docker([
    "inspect",
    "--format",
    "{{.State.ExitCode}} {{.State.OOMKilled}}",
    container,
  ]);
  return { logs, state };
});

/** Logs what the server takes: its memory now, and the size of what it keeps under `target`. */
export const measured = Effect.fn("Shipped.measured")(function* (
  recipe: Recipe,
  unitId: Ids.UnitId,
  installedMs: number,
) {
  const container = yield* Lab.serverOf(unitId);
  const memory = yield* Lab.docker([
    "stats",
    "--no-stream",
    "--format",
    "{{.MemUsage}}",
    container,
  ]);
  const disk = yield* Effect.forEach(
    recipe.volumes,
    (volume) => Lab.docker(["exec", container, "du", "-sh", volume.target]),
    { concurrency: 1 },
  );
  // Printed, not logged: the lab shows only warnings from its loggers.
  yield* Console.log(
    `recipe: ${recipe.slug} ready ${Math.round(installedMs / 1000)} s after its creation, memory ${memory}, disk ${Arr.join(disk, ", ")}`,
  );
});
