import { Catalog, type Ids } from "@alloco/contract";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, jsonText } from "@alloco/server/api/TestHttp.ts";
import * as StepRegistry from "@alloco/server/app/StepRegistry.ts";
import { BackupSteps } from "@alloco/server/backups/BackupSteps.ts";
import { STEPS as BACKUP_STEPS } from "@alloco/server/backups/BackupStepStates.ts";
import { RECIPE_STEPS } from "@alloco/server/recipes/RecipeSteps.ts";
import * as FileSteps from "@alloco/server/storage/files/FileSteps.ts";
import * as VolumeSteps from "@alloco/server/storage/VolumeSteps.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { UNIT_STEPS } from "@alloco/server/units/UnitSteps.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { booted, done, game, isSecretVersionId, unitNamed, onNode, status } from "#TestNode.ts";

/** The step tags of `unit`'s latest operation of `kind`, in order. */
const stepsOf = (unit: Ids.UnitId, kind: string) =>
  Effect.map(
    TestAccess.select`
      SELECT s.tag FROM operation_step s JOIN operation o ON o.id = s.operation_id
      WHERE o.id = (
        SELECT id FROM operation
        WHERE kind = ${kind} AND scope = ${`unit:${unit}`}
        ORDER BY created_at DESC LIMIT 1
      )
      ORDER BY s.idx
    `,
    Arr.map(([tag]) => String(tag)),
  );

layer(TestStore.platform, { buildPerTest: true })("app assembly", (it) => {
  it.effect("registers every step tag each zone declares, each once", () =>
    booted(
      Effect.gen(function* () {
        const registry = yield* StepRegistry.registry;
        const provisioner = yield* VolumeSteps.VolumeSteps;
        const files = yield* FileSteps.steps;
        const backups = yield* BackupSteps;
        const declared = [
          ...Object.keys(provisioner.steps),
          ...Object.keys(files),
          ...Object.keys(backups.steps),
          ...Object.values(BACKUP_STEPS),
          ...Object.values(RECIPE_STEPS),
          ...Object.values(UNIT_STEPS),
        ];
        const registered = new Set(Object.keys(registry.steps));
        assert.deepStrictEqual(
          Arr.filter(declared, (tag) => !registered.has(tag)),
          [],
        );
        assert.isDefined(registry.resumeWriters);
      }),
    ),
  );

  it.effect("creates, installs and starts a game through the assembled router", () =>
    onNode(function* (node) {
      const sent = yield* node.send.post(
        `/api/projects/${node.project.id}/units`,
        node.cookie,
        game(node),
      );
      yield* status(sent, 201);
      assert.notInclude(yield* jsonText(sent.json), "hunter2");
      const change = yield* as(Catalog.UnitChange)(sent.json);
      yield* Effect.flatMap(Effect.fromNullishOr(change.operationId), done);
      const steps = yield* stepsOf(change.unit.id, "unit.create");
      assert.deepStrictEqual(
        Arr.filter(steps, (tag) => !tag.startsWith("storage.")),
        [
          UNIT_STEPS.process,
          RECIPE_STEPS.stopWriters,
          RECIPE_STEPS.step,
          RECIPE_STEPS.restartWriters,
          UNIT_STEPS.restart,
        ],
      );
      const variables = yield* node.send
        .get(`/api/units/${change.unit.id}/variables`, node.cookie)
        .pipe(Effect.flatMap((read) => jsonText(read.json)));
      assert.include(variables, "RCON_PASSWORD");
      const stored =
        yield* TestAccess.select`SELECT input_json FROM operation UNION ALL SELECT checkpoint_json FROM operation_step`;
      const kept = yield* jsonText(stored);
      assert.notInclude(kept, "hunter2");
      const sealed = yield* TestAccess.select`SELECT secret_version_id FROM variable`;
      assert.isTrue(Arr.some(sealed, ([id]) => isSecretVersionId(id)));

      const unit = yield* unitNamed(node, "paper");
      assert.isTrue(Option.isSome(unit));
      assert.strictEqual(Option.getOrUndefined(unit)?.observedState, "running");
    }),
  );
});
