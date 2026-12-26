import { Catalog, type Ids } from "@alloco/contract";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import {
  answersProblem,
  as,
  jsonText,
  MiB,
  refused,
  revisionAt,
  type Sent,
} from "@alloco/server/api/TestHttp.ts";
import { Variables } from "@alloco/server/catalog/VariableService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { RECIPE_STEPS } from "@alloco/server/recipes/RecipeSteps.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";

import {
  booted,
  created,
  done,
  edited,
  IMAGE,
  type Node,
  powered,
  recipeRun,
  setUp,
  theGame,
  recipeOf,
  unitOf,
  volumeIn,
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

/** The same recipe, its install and key patch changed and its managed file gone. */
const RICHER = RICH.replace(
  'managedFiles:\n  - target: /data/eula.txt\n    content: "eula=true"\n',
  "",
)
  .replace("{ key: motd, value: hello }", "{ key: motd, value: richer }")
  .replace("echo installing", "echo installing more");

/** The same recipe, its managed file and key patch swapping targets. */
const FLIPPED = RICH.replace(
  'managedFiles:\n  - target: /data/eula.txt\n    content: "eula=true"\nkeyPatches:\n  - target: /data/server.properties\n    format: properties\n    entries:\n      - { key: motd, value: hello }\n',
  'managedFiles:\n  - target: /data/server.properties\n    content: "motd=file-now"\nkeyPatches:\n  - target: /data/eula.txt\n    format: properties\n    entries:\n      - { key: eula, value: true }\n',
).replace("wipe:\n  - volume: world\n    path: cache\n", "");

/** RICH with typed variables beside its own. */
const TYPED = RICH.replace(
  "  MOTD: { default: hello }\n",
  `  MOTD: { default: hello }
  SLOTS: { type: integer, min: 1, max: 100, default: "10" }
  MODE: { type: choice, options: [survival, creative], default: survival }
  PVP: { type: boolean }
`,
);

/** A recipe whose game also mounts `extra`, read-only. */
const TWO_VOLUMES = `
slug: two
name: Two
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "paper.jar"]
  workingDir: /data
volumes:
  - name: world
    target: /data
  - name: extra
    target: /extra
install:
  - name: Download
    shell: { script: "echo installing" }
update:
  - name: Upgrade
    shell: { script: "echo updating" }
`;

const decodeRecipe = as(Catalog.Recipe);

const richRecipe = (node: Node, yaml = RICH) =>
  node
    .send("/v1/recipes", {
      method: "POST",
      cookie: node.cookie,
      json: { slug: "rich", name: "Rich", yaml },
    })
    .pipe(Effect.flatMap((sent) => decodeRecipe(sent.json)));

/** A new revision of `recipe` from `yaml`. */
const revised = (node: Node, recipe: Ids.RecipeId, yaml: string) =>
  revisionAt(node.send, node.cookie, `/v1/recipes/${recipe}`, "recipe").pipe(
    Effect.flatMap((revision) =>
      node.send(`/v1/recipes/${recipe}`, {
        method: "PATCH",
        cookie: node.cookie,
        json: { yaml, revision },
      }),
    ),
    Effect.flatMap((sent) => decodeRecipe(sent.json)),
  );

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
  node.send(`/v1/projects/${node.project.id}/units`, { method: "POST", cookie: node.cookie, json });

type VariableChange =
  | {
      readonly op: "set";
      readonly key: string;
      readonly kind: "value" | "secret";
      readonly value: string;
    }
  | { readonly op: "remove"; readonly key: string };

/** Sends one variable edit to `owner` (`/v1/projects/…` or `/v1/units/…`) against its listed revision. */
const variableEdit = Effect.fn("variableEdit")(function* (
  node: Node,
  owner: string,
  change: VariableChange,
) {
  const listed = yield* node
    .send(`${owner}/variables`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.VariableList)(sent.json)));
  const revision = listed.variables.find((each) => each.key === change.key)?.revision ?? null;
  return yield* node.send(`${owner}/variables`, {
    method: "POST",
    cookie: node.cookie,
    json: { edits: [{ ...change, revision }] },
  });
});

const accepted = <E, R>(call: Effect.Effect<Sent, E, R>) =>
  Effect.flatMap(call, (sent) =>
    Effect.map(jsonText(sent.json), (body) => assert.strictEqual(sent.status, 200, body)),
  );

/** Every server container's environment, in creation order. */
const serverEnvs = Effect.flatMap(FakeEngine.FakeEngineControl, (control) =>
  Effect.map(control.created, (made) =>
    Arr.map(
      Arr.filter(made, ({ resolved }) => resolved.labels[Label.kind] === "server"),
      ({ id, resolved }) => ({ id, env: envLines(resolved.process) }),
    ),
  ),
);

layer(TestStore.platform, { buildPerTest: true })("labs/node/Unit recipes", (it) => {
  it.effect("gives a game its recipe's defaults, tmpfs, files and keys; secrets by version", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        yield* created(node, richGame(node, recipe.latestRevision.id));

        const journal =
          yield* TestAccess.select`SELECT input_json FROM operation UNION ALL SELECT checkpoint_json FROM operation_step`;
        const journaled = yield* jsonText(journal);
        assert.notInclude(journaled, "hunter2");

        const [server] = yield* serverEnvs;
        assert.includeMembers([...(server?.env ?? [])], ["MOTD=hello", "RCON_PASSWORD=hunter2"]);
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
    ),
  );

  it.effect("puts a rotated secret in a new container once the running game restarts", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const listed = yield* node
          .send(`/v1/units/${unit.id}/variables`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.VariableList)(sent.json)));
        const read =
          listed.variables.find((each) => each.key === "RCON_PASSWORD")?.revision ?? null;
        const rotated = yield* node.send(`/v1/units/${unit.id}/variables`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            edits: [
              {
                op: "set",
                key: "RCON_PASSWORD",
                kind: "secret",
                value: "swordfish",
                revision: read,
              },
            ],
          },
        });
        const rotatedBody = yield* jsonText(rotated.json);
        assert.strictEqual(rotated.status, 200, rotatedBody);
        const waiting = yield* unitOf(node, unit.id);
        assert.isTrue(waiting.config?.pendingRestart, "a new secret waits for a restart");
        yield* powered(node, unit.id, "restart");
        const [first, second] = yield* serverEnvs;
        assert.isDefined(second);
        assert.notStrictEqual(second?.id, first?.id);
        assert.include([...(second?.env ?? [])], "RCON_PASSWORD=swordfish");
        const after = yield* theGame(node);
        assert.strictEqual(after.observedState, "running");
        assert.isFalse(after.config?.pendingRestart);
      }),
    ),
  );

  it.effect("keeps a recipe's secret one when a create sends its value plain", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const plain = [{ key: "RCON_PASSWORD", kind: "value", value: "hunter2" }];
        const made = yield* refused(
          create(node, richGame(node, recipe.latestRevision.id, { variables: plain })),
          422,
        );
        assert.include(made.detail, "RCON_PASSWORD");
      }),
    ),
  );

  it.effect("keeps a recipe's secret one when the server's variables edit sends it plain", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const plain = { key: "RCON_PASSWORD", kind: "value", value: "hunter2", revision: 1 };
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const edits = yield* refused(
          node.send(`/v1/units/${unit.id}/variables`, {
            method: "POST",
            cookie: node.cookie,
            json: { edits: [{ op: "set", ...plain }] },
          }),
          422,
        );
        assert.include(edits.detail, "RCON_PASSWORD");
        const stored = yield* TestAccess.select`
          SELECT kind, value FROM variable WHERE key = 'RCON_PASSWORD'
        `;
        assert.deepStrictEqual(stored, [["secret", null]]);
      }),
    ),
  );

  it.effect("checks typed values on create, variable edits and a move", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node, TYPED);
        const revision = recipe.latestRevision.id;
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

        const listed = yield* node
          .send(`/v1/units/${unit.id}/variables`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.VariableList)(sent.json)));
        const revisionOf = (key: string) =>
          listed.variables.find((each) => each.key === key)?.revision ?? null;
        const edit = (key: string, value: string) =>
          node.send(`/v1/units/${unit.id}/variables`, {
            method: "POST",
            cookie: node.cookie,
            json: {
              edits: [{ op: "set", key, kind: "value", value, revision: revisionOf(key) }],
            },
          });
        const caseFolded = yield* refused(edit("PVP", "True"), 422);
        assert.strictEqual(caseFolded.detail, "PVP must be true or false.");
        const above = yield* refused(edit("SLOTS", "101"), 422);
        assert.strictEqual(above.detail, "SLOTS must be between 1 and 100.");
        const fits = yield* edit("SLOTS", "30");
        const fitsBody = yield* jsonText(fits.json);
        assert.strictEqual(fits.status, 200, fitsBody);
        const stored = yield* TestAccess.select`
          SELECT key, value FROM variable WHERE key IN ('MODE', 'PVP', 'SLOTS') ORDER BY key
        `;
        assert.deepStrictEqual(stored, [
          ["MODE", "survival"],
          ["SLOTS", "30"],
        ]);

        const narrower = TYPED.replace("[survival, creative], default: survival", "[hard]");
        const next = yield* revised(node, recipe.id, narrower);
        const move = yield* refused(
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision: unit.revision, recipeRevisionId: next.latestRevision.id },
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
    ),
  );

  it.effect("makes up a secret as long as the server's recipe says, unless told otherwise", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const yaml = RICH.replace(
          "  MOTD: { default: hello }\n",
          "  MOTD: { default: hello }\n  SEED: { secret: true, generate: { length: 48 } }\n",
        );
        const recipe = yield* richRecipe(node, yaml);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const own = `/v1/units/${unit.id}`;
        const lengthOf = Effect.fnUntraced(function* (key: string, extra: object = {}) {
          yield* variableEdit(node, own, { op: "remove", key });
          const { status } = yield* node.send(`${own}/variables`, {
            method: "POST",
            cookie: node.cookie,
            json: { edits: [{ op: "generate", key, revision: null, ...extra }] },
          });
          assert.strictEqual(status, 200);
          const { json } = yield* node.send(`${own}/variables/${key}/reveal`, {
            method: "POST",
            cookie: node.cookie,
          });
          return (yield* as(Catalog.RevealedSecret)(json)).value.length;
        });
        const lengths = [
          yield* lengthOf("SEED"),
          yield* lengthOf("SEED", { length: 20 }),
          yield* lengthOf("OTHER"),
        ];
        assert.deepStrictEqual(lengths, [48, 20, 32]);
      }),
    ),
  );

  it.effect("checks what a recipe server inherits when its project's variables change", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node, TYPED);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const project = `/v1/projects/${node.project.id}`;
        const own = `/v1/units/${unit.id}`;
        const plain = yield* refused(
          variableEdit(node, project, { op: "set", key: "PVP", kind: "value", value: "yes" }),
          422,
        );
        assert.strictEqual(plain.code, "invalid_variable_edit");
        assert.strictEqual(plain.detail, 'For server "paper": PVP must be true or false.');
        const sealed = yield* refused(
          variableEdit(node, project, { op: "set", key: "PVP", kind: "secret", value: "true" }),
          422,
        );
        assert.strictEqual(
          sealed.detail,
          'For server "paper": PVP is a boolean of the recipe: set it as a plain value.',
        );
        yield* accepted(
          variableEdit(node, project, { op: "set", key: "PVP", kind: "value", value: "true" }),
        );

        // The server keeps its own SLOTS, so the project's is not its to check, until it is removed.
        yield* accepted(
          variableEdit(node, project, { op: "set", key: "SLOTS", kind: "value", value: "500" }),
        );
        const fallback = yield* refused(
          variableEdit(node, own, { op: "remove", key: "SLOTS" }),
          422,
        );
        assert.strictEqual(
          fallback.detail,
          "SLOTS must be between 1 and 100 (the project's value).",
        );

        yield* accepted(
          variableEdit(node, project, {
            op: "set",
            key: "RCON_PASSWORD",
            kind: "secret",
            value: "swordfish",
          }),
        );
        yield* accepted(variableEdit(node, own, { op: "remove", key: "RCON_PASSWORD" }));
        const exposed = yield* refused(
          variableEdit(node, project, {
            op: "set",
            key: "RCON_PASSWORD",
            kind: "value",
            value: "private",
          }),
          422,
        );
        assert.include(exposed.detail, "RCON_PASSWORD must be stored as a secret");
        const gone = yield* refused(
          variableEdit(node, project, { op: "remove", key: "RCON_PASSWORD" }),
          422,
        );
        assert.strictEqual(gone.detail, 'For server "paper": RCON_PASSWORD is required.');
        const stored = yield* TestAccess.select`
          SELECT key, kind, value FROM variable WHERE project_id IS NOT NULL ORDER BY key
        `;
        assert.deepStrictEqual(stored, [
          ["PVP", "value", "true"],
          ["RCON_PASSWORD", "secret", null],
          ["SLOTS", "value", "500"],
        ]);
      }),
    ),
  );

  it.effect("checks inherited values when a recipe server is created or moved", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const project = `/v1/projects/${node.project.id}`;
        yield* accepted(
          variableEdit(node, project, { op: "set", key: "PVP", kind: "value", value: "yes" }),
        );
        const recipe = yield* richRecipe(node);
        const typed = (yield* revised(node, recipe.id, TYPED)).latestRevision.id;
        const made = yield* refused(create(node, richGame(node, typed)), 422);
        assert.strictEqual(made.detail, "PVP must be true or false (the project's value).");

        const rich = recipe.latestRevision.id;
        const unit = yield* created(node, richGame(node, rich));
        const move = (revision: Ids.RecipeRevisionId) =>
          refused(
            node.send(`/v1/units/${unit.id}`, {
              method: "PATCH",
              cookie: node.cookie,
              json: { revision: unit.revision, recipeRevisionId: revision },
            }),
            422,
          );
        const ill = yield* move(typed);
        assert.strictEqual(
          ill.detail,
          "PVP must be true or false (the project's value). Send its value with the move, or change it in the server's variables first.",
        );
        yield* accepted(variableEdit(node, project, { op: "remove", key: "PVP" }));
        yield* accepted(
          variableEdit(node, project, { op: "set", key: "PVP", kind: "secret", value: "true" }),
        );
        const hidden = yield* move(typed);
        assert.include(hidden.detail, "PVP is a boolean of the recipe: set it as a plain value");
        const kept = yield* unitOf(node, unit.id);
        assert.strictEqual(kept.config?.pinnedRecipeRevisionId, rich);

        // A move writes no default where the project sets the key: the project's SLOTS is used, so
        // it must fit the revision.
        yield* accepted(variableEdit(node, project, { op: "remove", key: "PVP" }));
        yield* accepted(
          variableEdit(node, project, { op: "set", key: "SLOTS", kind: "value", value: "500" }),
        );
        const tooMany = yield* refused(
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision: (yield* unitOf(node, unit.id)).revision, recipeRevisionId: typed },
          }),
          422,
        );
        assert.strictEqual(
          tooMany.detail,
          "SLOTS must be between 1 and 100 (the project's value). Send its value with the move, or change it in the server's variables first.",
        );
        yield* accepted(
          variableEdit(node, project, { op: "set", key: "SLOTS", kind: "value", value: "50" }),
        );
        yield* edited(node, unit.id, { recipeRevisionId: typed });
        const slots = yield* TestAccess.select`
          SELECT value FROM variable WHERE unit_id = ${unit.id} AND key = 'SLOTS'
        `;
        assert.deepStrictEqual(slots, [], "the project's 50 is used, not the default 10");
      }),
    ),
  );

  it.effect("checks a reinstall's whole environment before it backs up or wipes anything", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node, TYPED);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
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
        const world = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(node.volume.id));
        assert.isUndefined(world.incomplete);
      }),
    ),
  );

  it.effect("moves a game to a revision with the same runtime, reconciling files and keys", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const next = yield* revised(node, recipe.id, RICHER);
        yield* edited(node, unit.id, { recipeRevisionId: next.latestRevision.id });
        const desired = yield* TestAccess.select`
            SELECT s.recipe_revision_id FROM unit u JOIN effective_spec s
            ON s.id = u.desired_spec_id WHERE u.id = ${unit.id}
          `;
        assert.deepStrictEqual(desired, [[next.latestRevision.id]]);
        const managed = yield* TestAccess.select`SELECT target FROM managed_file`;
        assert.deepStrictEqual(managed, []);
        const keys = yield* TestAccess.select`SELECT entries_json FROM key_patch`;
        const patches = yield* jsonText(keys);
        assert.include(patches, "richer");
      }),
    ),
  );

  it.effect("refuses moving a game to a revision needing a volume it does not mount", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const wider = RICH.replace(
          "volumes:\n  - name: world\n    target: /data\n",
          "volumes:\n  - name: world\n    target: /data\n  - name: mods\n    target: /mods\n",
        );
        const next = yield* revised(node, recipe.id, wider);
        const move = yield* refused(
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision: unit.revision, recipeRevisionId: next.latestRevision.id },
          }),
          422,
        );
        assert.include(move.detail, "mods volume needs a mount at /mods");
        const kept = yield* unitOf(node, unit.id);
        assert.strictEqual(kept.config?.pinnedRecipeRevisionId, recipe.latestRevision.id);
      }),
    ),
  );

  it.effect("flips recipe-owned targets cleanly between managed files and key patches", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const next = yield* revised(node, recipe.id, FLIPPED);
        yield* edited(node, unit.id, { recipeRevisionId: next.latestRevision.id });
        const files =
          yield* TestAccess.select`SELECT target FROM managed_file WHERE unit_id = ${unit.id}`;
        const patches =
          yield* TestAccess.select`SELECT target FROM key_patch WHERE unit_id = ${unit.id}`;
        assert.deepStrictEqual(files, [["/data/server.properties"]]);
        assert.deepStrictEqual(patches, [["/data/eula.txt"]]);
      }),
    ),
  );

  it.effect("writes a recipe file into the volume, and leaves it there once dropped", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const recipe = yield* richRecipe(node);
        const unit = yield* created(node, richGame(node, recipe.latestRevision.id));
        const readDb = yield* ReadDb;
        const record = yield* readDb.read(VolumeRows.fetchVolume(node.volume.id));
        const eula = `${record.allocation?.directory ?? ""}/eula.txt`;
        const host = yield* FakeHostControl;
        const written = yield* host.entry(eula);
        assert.deepInclude(written, { type: "file", uid: hostUid(1000), gid: hostGid(1000) });
        const control = yield* FakeEngine.FakeEngineControl;
        const made = yield* control.created;
        const bound = Arr.flatMap(made, ({ resolved }) =>
          Arr.filter(resolved.mounts, (mount) => mount.target === "/data/eula.txt"),
        );
        assert.deepStrictEqual(bound, [], "nothing is mounted over the volume");

        // Dropped while the game runs: a plain file stays as it lies, and a restart rewrites nothing.
        yield* host.addFile(eula, new TextEncoder().encode("eula=edited"), {
          uid: hostUid(1000),
          gid: hostGid(1000),
        });
        const next = yield* revised(node, recipe.id, RICHER);
        const saved = yield* edited(node, unit.id, { recipeRevisionId: next.latestRevision.id });
        assert.strictEqual(saved.observedState, "running");
        const textAt = Effect.map(host.entry(eula), (entry) =>
          entry?.type === "file" ? new TextDecoder().decode(entry.content) : undefined,
        );
        const dropped = yield* textAt;
        assert.strictEqual(dropped, "eula=edited");
        yield* powered(node, unit.id, "restart");
        const restarted = yield* textAt;
        assert.strictEqual(restarted, "eula=edited");
      }),
    ),
  );

  it.effect("installs on the game's IP and respects read-only mounts", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* created(node, {
          name: "paper",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ volumeId: node.volume.id, target: "/data", readOnly: true }],
        });
        const control = yield* FakeEngine.FakeEngineControl;
        const made = yield* control.created;
        const installs = Arr.filter(
          made,
          ({ resolved }) => resolved.labels[Label.kind] === "installer",
        );
        assert.isNotEmpty(installs);
        for (const { resolved } of installs) {
          assert.include(resolved.network, { mode: "bridge", ipv4Address: unit.bridgeIp });
          assert.isTrue(
            Arr.every(
              resolved.mounts,
              (mount) => mount.target !== "/data" || mount.readOnly === true,
            ),
          );
        }
        const reinstall = yield* refused(
          node.send(`/v1/units/${unit.id}/actions/reinstall`, {
            method: "POST",
            cookie: node.cookie,
          }),
          422,
        );
        assert.include(reinstall.detail, "read-only");
      }),
    ),
  );

  it.effect("leaves running a server that writes a volume its recipe only reads", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const game = yield* created(node, {
          name: "paper",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ volumeId: node.volume.id, target: "/data", readOnly: true }],
        });
        const web = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
          mounts: [{ volumeId: node.volume.id, target: "/srv" }],
          start: true,
        });
        const runs = TestAccess.select`SELECT count(*) FROM run WHERE unit_id = ${web.id}`;
        const before = yield* runs;
        assert.deepStrictEqual(before, [[1]]);
        // Its installer mounts the volume read-only, so `web` is no writer it must stop.
        const update = yield* recipeRun(node, game.id, "update");
        yield* done(update);
        const after = yield* runs;
        assert.deepStrictEqual(after, [[1]], "never stopped, so never started again");
        const now = yield* unitOf(node, web.id);
        assert.strictEqual(now.observedState, "running");
      }),
    ),
  );

  it.effect("leaves running a server that writes only the volume its recipe reads", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const extra = yield* volumeIn(node, node.project.id, "extra");
        const revision = yield* recipeOf(node, { slug: "two", name: "Two", yaml: TWO_VOLUMES });
        const game = yield* created(node, {
          name: "paper",
          kind: "game",
          recipeRevisionId: revision,
          mounts: [
            { volumeId: node.volume.id, target: "/data" },
            { volumeId: extra.id, target: "/extra", readOnly: true },
          ],
        });
        // It writes `extra`, which the recipe only reads, and only reads `world`: it is none of
        // the run's writers, so nothing locked it.
        const web = yield* created(node, {
          name: "web",
          kind: "app",
          process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
          mounts: [
            { volumeId: node.volume.id, target: "/srv", readOnly: true },
            { volumeId: extra.id, target: "/files" },
          ],
          start: true,
        });
        const runs = TestAccess.select`SELECT count(*) FROM run WHERE unit_id = ${web.id}`;
        const update = yield* recipeRun(node, game.id, "update");
        yield* done(update);
        const after = yield* runs;
        assert.deepStrictEqual(after, [[1]], "never stopped, so never started again");
      }),
    ),
  );

  it.effect(
    "leaves running a server that only reads its volume through an update's safety copy",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const game = yield* created(node, {
            name: "paper",
            kind: "game",
            recipeRevisionId: node.revision,
            mounts: [{ volumeId: node.volume.id, target: "/data" }],
          });
          const reader = yield* created(node, {
            name: "reader",
            kind: "app",
            process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
            mounts: [{ volumeId: node.volume.id, target: "/srv", readOnly: true }],
            start: true,
          });
          const runs = TestAccess.select`SELECT count(*) FROM run WHERE unit_id = ${reader.id}`;
          // The update locked, and may restart, only the volume's writers: a reader is none.
          const update = yield* recipeRun(node, game.id, "update");
          yield* done(update);
          const after = yield* runs;
          assert.deepStrictEqual(after, [[1]], "never stopped, so never started again");
          const now = yield* unitOf(node, reader.id);
          assert.strictEqual(now.observedState, "running");
          // Nor paused for the copy: the run had stopped the game, the only writer, before it.
          const calls = yield* (yield* FakeEngine.FakeEngineControl).calls;
          assert.notInclude(calls, "pause container");
        }),
      ),
  );

  it.effect("passes unit process tmpfs through to the container and refuses duplicates", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const duplicate = yield* create(node, {
          name: "bad-tmpfs",
          kind: "app",
          process: {
            image: IMAGE,
            user: { uid: 1000, gid: 1000 },
            tmpfs: [{ path: "/run/mysqld" }, { path: "/run/mysqld", sizeMiB: 16 }],
          },
        });
        assert.include([400, 422], duplicate.status);

        const nginx = yield* created(node, {
          name: "nginx",
          kind: "app",
          process: {
            image: IMAGE,
            user: { uid: 1000, gid: 1000 },
            tmpfs: [
              { path: "/var/cache/nginx" },
              { path: "/run/nginx", sizeMiB: 16, mode: "0755" },
            ],
          },
          start: true,
        });
        assert.deepStrictEqual(nginx.config?.process?.tmpfs, [
          { path: "/var/cache/nginx", sizeMiB: 64, mode: "1777" },
          { path: "/run/nginx", sizeMiB: 16, mode: "0755" },
        ]);
        const control = yield* FakeEngine.FakeEngineControl;
        const bodies = yield* control.created;
        const resolved = bodies.find(
          (each) => each.resolved.labels[Label.unit] === nginx.id,
        )?.resolved;
        const tmpfsAt = (path: string) =>
          Arr.map(
            Arr.filter(resolved?.tmpfs ?? [], (entry) => entry.path === path),
            (entry) => ({ exec: entry.exec, bytes: entry.bytes, mode: entry.mode.toString(8) }),
          );
        assert.deepStrictEqual(tmpfsAt("/var/cache/nginx"), [
          { exec: false, bytes: 67108864, mode: "1777" },
        ]);
        assert.deepStrictEqual(tmpfsAt("/run/nginx"), [
          { exec: false, bytes: 16777216, mode: "755" },
        ]);
      }),
    ),
  );

  it.effect("passes capabilities and /dev/shm to the container, and keeps /dev/shm in memory", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const process = {
          image: IMAGE,
          user: { uid: 0, gid: 0 },
          capAdd: ["SETGID", "CHOWN", "SETUID", "CHOWN"],
          shmSizeBytes: 256 * MiB,
        };
        const app = yield* created(node, {
          name: "nextcloud",
          kind: "app",
          process,
          limits: { ...Catalog.DEFAULT_LIMITS, memoryMiB: 512 },
          start: true,
        });
        assert.deepStrictEqual(app.config?.process?.capAdd, ["CHOWN", "SETUID", "SETGID"]);
        assert.strictEqual(app.config?.process?.shmSizeBytes, 256 * MiB);
        const control = yield* FakeEngine.FakeEngineControl;
        const bodyOf = Effect.map(
          control.created,
          (bodies) =>
            bodies.findLast((each) => each.resolved.labels[Label.unit] === app.id)?.resolved,
        );
        const resolved = yield* bodyOf;
        assert.deepStrictEqual(resolved?.capabilities, ["CHOWN", "SETUID", "SETGID"]);
        assert.strictEqual(resolved?.shmBytes, 256 * MiB);

        const reordered = yield* node.send(`/v1/units/${app.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: {
            revision: app.revision,
            process: { ...process, capAdd: ["SETUID", "CHOWN", "SETGID"] },
          },
        });
        assert.strictEqual((yield* as(Catalog.UnitChange)(reordered.json)).operationId, null);

        const cleared = yield* edited(node, app.id, {
          process: { ...process, capAdd: [], shmSizeBytes: null },
        });
        assert.deepStrictEqual(cleared.config?.process?.capAdd, []);
        assert.isNull(cleared.config?.process?.shmSizeBytes);
        assert.isTrue(cleared.config?.pendingRestart);
        yield* powered(node, app.id, "restart");
        const restarted = yield* bodyOf;
        assert.deepStrictEqual(restarted?.capabilities, []);
        assert.strictEqual(restarted?.shmBytes, 128 * MiB, "a quarter of 512 MiB");

        const tooBig = yield* refused(
          create(node, {
            name: "too-big",
            kind: "app",
            process: { ...process, shmSizeBytes: 2048 * MiB },
          }),
          422,
        );
        assert.include(tooBig.detail, "memory limit (1024 MiB)");
        const shrunk = yield* refused(
          node.send(`/v1/units/${app.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: {
              revision: cleared.revision,
              process: { ...process, shmSizeBytes: 300 * MiB },
              limits: { ...Catalog.DEFAULT_LIMITS, memoryMiB: 256 },
            },
          }),
          422,
        );
        assert.include(shrunk.detail, "memory limit (256 MiB)");
        for (const capAdd of [["SYS_ADMIN"], ["NET_ADMIN"], ["DAC_READ_SEARCH"], ["chown"]]) {
          yield* answersProblem(
            create(node, { name: "caps", kind: "app", process: { ...process, capAdd } }),
            400,
          );
        }
        yield* answersProblem(
          create(node, { name: "shm", kind: "app", process: { ...process, shmSizeBytes: 1024 } }),
          400,
        );
      }),
    ),
  );

  it.effect("refuses excess and removed fields in a create or an edit with 400", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const stale = { image: IMAGE, user: { uid: 1000, gid: 1000 }, javaVolumeHome: true };
        const staleCreate = yield* create(node, {
          name: "stale-java",
          kind: "app",
          process: stale,
        });
        yield* answersProblem(Effect.succeed(staleCreate), 400);
        const staleCreateBody = yield* jsonText(staleCreate.json);
        assert.include(staleCreateBody, "javaVolumeHome");

        const unit = yield* created(node, {
          name: "clean-app",
          kind: "app",
          process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
        });
        const staleEdit = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { revision: unit.revision, process: stale },
        });
        yield* answersProblem(Effect.succeed(staleEdit), 400);
        const staleEditBody = yield* jsonText(staleEdit.json);
        assert.include(staleEditBody, "javaVolumeHome");

        const unexpected = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { revision: unit.revision, unexpected: true },
        });
        yield* answersProblem(Effect.succeed(unexpected), 400);
        const unexpectedBody = yield* jsonText(unexpected.json);
        assert.include(unexpectedBody, "unexpected");
      }),
    ),
  );
});
