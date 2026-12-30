/**
 * Moving a server to another revision of its recipe with the values that revision needs: one
 * step, all or nothing, its secrets sealed before anything is journaled.
 */
import { Catalog, type Ids, OperationSteps } from "@alloco/contract";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { refused, bodyAs } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  booted,
  created,
  edited,
  ended,
  IMAGE,
  NAMED,
  type Node,
  recipeOf,
  setUp,
  status,
  withNamedImage,
  unitOf,
  journal,
  revise,
} from "#TestNode.ts";

const DATABASE = `
slug: db
name: Database
kind: app
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
volumes:
  - { name: data, target: /var/lib/postgresql }
variables:
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
`;

/** The revision a move goes to: it asks for a name, a token, and has a default. */
const NEEDS = DATABASE.replace(
  "variables:\n",
  `variables:
  APP_NAME: { required: true }
  APP_TOKEN: { secret: true, required: true }
  PGTZ: { default: UTC }
`,
);

const SECRET = "token-that-must-never-be-journaled";

const database = (node: Node, revision: Ids.RecipeRevisionId) => ({
  name: "db",
  kind: "app",
  recipeRevisionId: revision,
  mounts: [{ volumeId: node.volume.id, target: "/var/lib/postgresql" }],
  start: true,
});

const move = (node: Node, unit: Ids.UnitId, json: Readonly<Record<string, unknown>>) =>
  Effect.flatMap(unitOf(node, unit), ({ revision }) =>
    node.send.patch(`/api/units/${unit}`, node.cookie, { revision, ...json }),
  );

const ownRows = (unit: Ids.UnitId) =>
  TestAccess.select`SELECT key, kind, value FROM variable WHERE unit_id = ${unit} ORDER BY key`;

/** A server on the first revision, and the revision that needs values. */
const scene = Effect.gen(function* () {
  const node = yield* setUp();
  const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
  const unit = yield* created(node, database(node, first));
  const later = yield* revise(node, unit.recipeId ?? "", NEEDS);
  return { node, unit, first, later };
});

/** The server changed nothing: same revision and own variables, no restart pending. */
const unchanged = Effect.fn("unchanged")(function* (
  node: Node,
  unit: Catalog.Unit,
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
) {
  const now = yield* unitOf(node, unit.id);
  assert.strictEqual(now.config?.pinnedRecipeRevisionId, unit.config?.pinnedRecipeRevisionId);
  const held = yield* ownRows(unit.id);
  assert.deepStrictEqual(held, rows);
  assert.isFalse(now.config?.pendingRestart, "nothing waits for a restart");
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Recipe moves", (it) => {
  it.effect("moves with the values its revision needs in one step, the secret sealed", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later } = yield* scene;
        const moved = yield* edited(node, unit.id, {
          recipeRevisionId: later,
          values: { APP_NAME: "shop", APP_TOKEN: SECRET },
        });

        assert.strictEqual(moved.config?.pinnedRecipeRevisionId, later);
        const rows = yield* ownRows(unit.id);
        assert.deepStrictEqual(
          rows.map(([key, kind, value]) => [
            key,
            kind,
            key === "APP_NAME" || key === "PGTZ" ? value : null,
          ]),
          [
            ["APP_NAME", "value", "shop"],
            ["APP_TOKEN", "secret", null],
            ["PGTZ", "value", "UTC"],
            ["POSTGRES_PASSWORD", "secret", null],
          ],
        );
        const token = yield* node.send
          .post(`/api/units/${unit.id}/variables/APP_TOKEN/reveal`, node.cookie)
          .pipe(bodyAs(Catalog.RevealedSecret));
        assert.strictEqual(token.value, SECRET);
        const kept = yield* journal;
        assert.notInclude(kept, SECRET, "no plaintext in the journal");
        assert.include(kept, "shop", "plain values travel as they are");
      }),
    ),
  );

  it.effect("changes nothing when a move with values is refused", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later } = yield* scene;
        const rows = yield* ownRows(unit.id);
        const values = { APP_NAME: "shop", APP_TOKEN: SECRET };

        const alone = yield* refused(move(node, unit.id, { values }), 422);
        assert.strictEqual(
          alone.detail,
          "Values go with a move: send the recipeRevisionId they are for.",
        );
        const stranger = yield* refused(
          move(node, unit.id, { recipeRevisionId: later, values: { ...values, OTHER: "x" } }),
          422,
        );
        assert.strictEqual(
          stranger.detail,
          "Database declares no OTHER: values are for its variables.",
        );
        const missing = yield* refused(
          move(node, unit.id, { recipeRevisionId: later, values: { APP_NAME: "shop" } }),
          422,
        );
        assert.strictEqual(
          missing.detail,
          "APP_TOKEN is required. Send its value with the move, or change it in the server's variables first.",
        );

        // A revision the server's volumes refuse, asked with every value it needs.
        const elsewhere = yield* revise(
          node,
          unit.recipeId ?? "",
          NEEDS.replace("uid: 1000, gid: 1000", "uid: 70, gid: 70"),
        );
        const owned = yield* refused(
          move(node, unit.id, { recipeRevisionId: elsewhere, values }),
          422,
        );
        assert.include(owned.detail ?? "", "The server runs as 70:70");

        yield* unchanged(node, unit, rows);
        const kept = yield* journal;
        assert.notInclude(kept, SECRET);
        const referenced = yield* TestAccess.select`
          SELECT count(*) FROM variable v JOIN secret_version s ON s.id = v.secret_version_id
          WHERE s.key_name = 'APP_TOKEN'
        `;
        assert.deepStrictEqual(referenced, [[0]], "no variable holds a refused move's secret");
      }),
    ),
  );

  it.effect("refuses a move whose values someone saved while it ran", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit } = yield* scene;
        yield* withNamedImage;
        const later = yield* revise(node, unit.recipeId ?? "", NEEDS.replace(IMAGE, NAMED));
        const lookup = yield* (yield* FakeEngineControl).pauseNext("resolve image");
        const { operationId } = yield* move(node, unit.id, {
          recipeRevisionId: later,
          values: { APP_NAME: "mine", APP_TOKEN: SECRET },
        }).pipe(bodyAs(Catalog.UnitChange));
        yield* Deferred.await(lookup.reached);
        const edit = { op: "set", key: "APP_NAME", kind: "value", value: "theirs", revision: null };
        const saved = yield* node.send.post(`/api/units/${unit.id}/variables`, node.cookie, {
          edits: [edit],
        });
        yield* status(saved, 200);
        yield* Deferred.succeed(lookup.release, undefined);

        const end = yield* ended(operationId);
        assert.strictEqual(end.state, "failed");
        assert.include(end.error ?? "", "APP_NAME changed since the move was asked for");
        const told = yield* node.send.get(`/api/operations/${end.id}`, node.cookie);
        assert.nestedPropertyVal(told.json, "operation.problem.code", "stale_revision");
        const rows = yield* ownRows(unit.id);
        assert.deepStrictEqual(rows[0], ["APP_NAME", "value", "theirs"]);
        const now = yield* unitOf(node, unit.id);
        assert.strictEqual(now.config?.pinnedRecipeRevisionId, unit.config?.pinnedRecipeRevisionId);
      }),
    ),
  );

  it.effect("finishes an edit that v2026.12.15 journaled without a basis", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit } = yield* scene;
        yield* withNamedImage;
        const later = yield* revise(node, unit.recipeId ?? "", DATABASE.replace(IMAGE, NAMED));
        const lookup = yield* (yield* FakeEngineControl).pauseNext("resolve image");
        const { operationId } = yield* move(node, unit.id, { recipeRevisionId: later }).pipe(
          bodyAs(Catalog.UnitChange),
        );
        yield* Deferred.await(lookup.reached);
        const basis = TestAccess.select`
          SELECT json_extract(checkpoint_json, '$.input.basis') FROM operation_step
          WHERE operation_id = ${operationId} AND tag = ${OperationSteps.UNIT.commitEdit}
        `;
        const journaled = yield* basis;
        assert.deepStrictEqual(journaled, [["{}"]]);
        yield* TestStore.write(
          WriteSql.use(
            (sql) => sql`
              UPDATE operation_step SET checkpoint_json = json_remove(checkpoint_json, '$.input.basis')
              WHERE operation_id = ${operationId}
            `,
          ),
        );
        const released = yield* basis;
        assert.deepStrictEqual(released, [[null]]);
        yield* Deferred.succeed(lookup.release, undefined);
        const end = yield* ended(operationId);
        assert.strictEqual(end.state, "done", end.error ?? "");
        const now = yield* unitOf(node, unit.id);
        assert.strictEqual(now.config?.pinnedRecipeRevisionId, later);
      }),
    ),
  );
});
