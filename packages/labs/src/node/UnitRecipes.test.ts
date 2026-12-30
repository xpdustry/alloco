import { Catalog, type Ids } from "@alloco/contract";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { refused, bodyAs } from "@alloco/server/api/TestHttp.ts";
import { Variables } from "@alloco/server/catalog/Variables.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { RECIPE_STEPS } from "@alloco/server/recipes/RecipeSteps.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import {
  created,
  IMAGE,
  type Node,
  powered,
  recipeRun,
  theGame,
  unitOf,
  onNode,
  status,
  journal,
  recipeOf,
  revise,
  serversMade,
} from "#TestNode.ts";

const RICH = `
slug: rich
name: Rich
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "server.jar"]
  workingDir: /data
volumes:
  - name: world
    target: /data
tmpfs:
  - path: /var/cache/rich
    sizeMiB: 32
    mode: "0755"
variables:
  RCON_PASSWORD: { secret: true, required: true }
  MOTD: { default: hello }
managedFiles:
  - target: /data/eula.txt
    content: "eula=true"
keyPatches:
  - target: /data/server.properties
    format: properties
    entries:
      - { key: motd, value: hello }
wipe:
  - volume: world
    path: cache
install:
  - name: Download
    shell: { script: "echo installing" }
`;

/** RICH with typed variables beside its own. */
const TYPED = RICH.replace(
  "  MOTD: { default: hello }\n",
  `  MOTD: { default: hello }
  SLOTS: { type: integer, min: 1, max: 100, default: "10" }
  MODE: { type: choice, options: [survival, creative], default: survival }
  PVP: { type: boolean }
`,
);

const RECIPE = { slug: "rich", name: "Rich", yaml: RICH };

const richGame = (node: Node, revision: Ids.RecipeRevisionId, extra: object = {}) => ({
  name: "paper",
  kind: "game",
  recipeRevisionId: revision,
  mounts: [{ volumeId: node.volume.id, target: "/data" }],
  variables: [{ key: "RCON_PASSWORD", kind: "secret", value: "hunter2" }],
  start: true,
  ...extra,
});

const create = (node: Node, json: unknown) =>
  node.send.post(`/api/projects/${node.project.id}/units`, node.cookie, json);

const envOf = (made: Effect.Success<typeof serversMade>[number] | undefined) =>
  made === undefined ? [] : [...envLines(made.resolved.process)];

layer(TestStore.platform, { buildPerTest: true })("labs/node/Unit recipes", (it) => {
  it.effect("gives a game its recipe's defaults, tmpfs, files and keys; secrets by version", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, RECIPE);
      yield* created(node, richGame(node, revision));

      assert.notInclude(yield* journal, "hunter2");

      const [server] = yield* serversMade;
      assert.includeMembers(envOf(server), ["MOTD=hello", "RCON_PASSWORD=hunter2"]);
      const files =
        yield* TestAccess.select`SELECT target FROM managed_file UNION ALL SELECT target FROM key_patch`;
      assert.deepStrictEqual(files, [["/data/eula.txt"], ["/data/server.properties"]]);
      const sealed =
        yield* TestAccess.select`SELECT kind, value, secret_version_id IS NOT NULL FROM variable ORDER BY key`;
      assert.deepStrictEqual(sealed, [
        ["value", "hello", 0],
        ["secret", null, 1],
      ]);

      const game = yield* theGame(node);
      assert.deepStrictEqual(game.config?.process?.tmpfs, [
        { path: "/var/cache/rich", sizeMiB: 32, mode: "0755" },
      ]);
    }),
  );

  it.effect("puts a rotated secret in a new container once the running game restarts", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, RECIPE);
      const unit = yield* created(node, richGame(node, revision));
      const listed = yield* node.send
        .get(`/api/units/${unit.id}/variables`, node.cookie)
        .pipe(bodyAs(Catalog.VariableList));
      const read = listed.variables.find((each) => each.key === "RCON_PASSWORD")?.revision ?? null;
      const rotated = yield* node.send.post(`/api/units/${unit.id}/variables`, node.cookie, {
        edits: [
          {
            op: "set",
            key: "RCON_PASSWORD",
            kind: "secret",
            value: "swordfish",
            revision: read,
          },
        ],
      });
      yield* status(rotated, 200);
      const waiting = yield* unitOf(node, unit.id);
      assert.isTrue(waiting.config?.pendingRestart, "a new secret waits for a restart");
      yield* powered(node, unit.id, "restart");
      const [first, second] = yield* serversMade;
      assert.isDefined(second);
      assert.notStrictEqual(second?.id, first?.id);
      assert.include(envOf(second), "RCON_PASSWORD=swordfish");
      const after = yield* theGame(node);
      assert.strictEqual(after.observedState, "running");
      assert.isFalse(after.config?.pendingRestart);
    }),
  );

  it.effect("keeps a recipe's secret one when the server's variables edit sends it plain", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, RECIPE);
      const plain = { key: "RCON_PASSWORD", kind: "value", value: "hunter2", revision: 1 };
      const unit = yield* created(node, richGame(node, revision));
      const edits = yield* refused(
        node.send.post(`/api/units/${unit.id}/variables`, node.cookie, {
          edits: [{ op: "set", ...plain }],
        }),
        422,
      );
      assert.include(edits.detail, "RCON_PASSWORD");
      const stored = yield* TestAccess.select`
          SELECT kind, value FROM variable WHERE key = 'RCON_PASSWORD'
        `;
      assert.deepStrictEqual(stored, [["secret", null]]);
    }),
  );

  it.effect("checks typed values on create, variable edits and a move", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, { ...RECIPE, yaml: TYPED });
      const badCreate = yield* refused(
        create(node, richGame(node, revision, { values: { SLOTS: "07" } })),
        422,
      );
      assert.include(badCreate.detail, "SLOTS must be a whole number");
      const secretFlag = [
        { key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
        { key: "PVP", kind: "secret", value: "true" },
      ];
      const hiddenFlag = yield* refused(
        create(node, richGame(node, revision, { variables: secretFlag })),
        422,
      );
      assert.include(hiddenFlag.detail, "PVP is a boolean of the recipe");
      const unit = yield* created(node, richGame(node, revision, { values: { SLOTS: "20" } }));

      const listed = yield* node.send
        .get(`/api/units/${unit.id}/variables`, node.cookie)
        .pipe(bodyAs(Catalog.VariableList));
      const revisionOf = (key: string) =>
        listed.variables.find((each) => each.key === key)?.revision ?? null;
      const edit = (key: string, value: string) =>
        node.send.post(`/api/units/${unit.id}/variables`, node.cookie, {
          edits: [{ op: "set", key, kind: "value", value, revision: revisionOf(key) }],
        });
      const caseFolded = yield* refused(edit("PVP", "True"), 422);
      assert.strictEqual(caseFolded.detail, "PVP must be true or false.");
      const above = yield* refused(edit("SLOTS", "101"), 422);
      assert.strictEqual(above.detail, "SLOTS must be between 1 and 100.");
      const fits = yield* edit("SLOTS", "30");
      yield* status(fits, 200);
      const stored = yield* TestAccess.select`
          SELECT key, value FROM variable WHERE key IN ('MODE', 'PVP', 'SLOTS') ORDER BY key
        `;
      assert.deepStrictEqual(stored, [
        ["MODE", "survival"],
        ["SLOTS", "30"],
      ]);

      const narrower = TYPED.replace("[survival, creative], default: survival", "[hard]");
      const next = yield* revise(node, unit.recipeId ?? "", narrower);
      const move = yield* refused(
        node.send.patch(`/api/units/${unit.id}`, node.cookie, {
          revision: unit.revision,
          recipeRevisionId: next,
        }),
        422,
      );
      assert.strictEqual(
        move.detail,
        "MODE must be one of: hard. Send its value with the move, or change it in the server's variables first.",
      );
      const kept = yield* unitOf(node, unit.id);
      assert.strictEqual(kept.config?.pinnedRecipeRevisionId, revision);
    }),
  );

  it.effect("checks a reinstall's whole environment before it backs up or wipes anything", () =>
    onNode(function* (node) {
      const revision = yield* recipeOf(node, { ...RECIPE, yaml: TYPED });
      const unit = yield* created(node, richGame(node, revision));
      // An inherited secret no request checked: written without the API's guard.
      const variables = yield* Variables;
      yield* variables.edit(node.admin, { kind: "project", id: node.project.id }, [
        { op: "set", key: "PVP", kind: "secret", value: "maybe" },
      ]);
      const operationId = yield* recipeRun(node, unit.id, "reinstall");
      const ended = yield* (yield* OperationRunner).awaitOperation(operationId);
      assert.strictEqual(ended.state, "failed", ended.error ?? "");
      assert.include(ended.error ?? "", "PVP must be true or false");
      assert.notInclude(ended.error ?? "", "maybe");
      const ran = Arr.filter(ended.steps, (step) => step.state !== "cancelled");
      assert.deepStrictEqual(
        Arr.map(ran, (step) => [step.tag, step.state]),
        [[RECIPE_STEPS.check, "failed"]],
      );
      const backups = yield* TestAccess.select`SELECT id FROM backup`;
      assert.deepStrictEqual(backups, []);
    }),
  );
});
