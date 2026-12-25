/**
 * Moving a server to another revision of its recipe with the values that revision needs: one
 * step, all or nothing, its secrets sealed before anything is journaled.
 */
import { Catalog, type Ids } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { as, jsonText, refused, revisionAt } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  booted,
  created,
  done,
  edited,
  ended,
  IMAGE,
  NAMED,
  type Node,
  recipeOf,
  setUp,
  status,
  unitOf,
  withNamedImage,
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

const revise = (node: Node, recipe: string, yaml: string) =>
  revisionAt(node.send, node.cookie, `/v1/recipes/${recipe}`, "recipe").pipe(
    Effect.flatMap((revision) =>
      node.send(`/v1/recipes/${recipe}`, {
        method: "PATCH",
        cookie: node.cookie,
        json: { yaml, revision },
      }),
    ),
    Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
    Effect.map((made) => made.latestRevision.id),
  );

const move = (node: Node, unit: Ids.UnitId, json: Readonly<Record<string, unknown>>) =>
  Effect.flatMap(unitOf(node, unit), ({ revision }) =>
    node.send(`/v1/units/${unit}`, {
      method: "PATCH",
      cookie: node.cookie,
      json: { revision, ...json },
    }),
  );

const ownRows = (unit: Ids.UnitId) =>
  TestAccess.select`SELECT key, kind, value FROM variable WHERE unit_id = ${unit} ORDER BY key`;

const Problem = Schema.Struct({ code: Schema.String, detail: Schema.optionalKey(Schema.String) });

const reveal = (node: Node, unit: Ids.UnitId, key: string) =>
  node
    .send(`/v1/units/${unit}/variables/${key}/reveal`, { method: "POST", cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.RevealedSecret)(sent.json)));

/** Everything the journal keeps of operations: their requests, inputs and checkpoints. */
const journal = Effect.gen(function* () {
  const rows = yield* TestAccess.select`
    SELECT request_key || input_json FROM operation
    UNION ALL SELECT checkpoint_json FROM operation_step
  `;
  return yield* jsonText(rows);
});

/** A server on the first revision, and the revision that needs values. */
const scene = Effect.gen(function* () {
  const node = yield* setUp();
  const first = yield* recipeOf(node, { slug: "db", name: "Database", yaml: DATABASE });
  const unit = yield* created(node, database(node, first));
  const later = yield* revise(node, unit.recipeId ?? "", NEEDS);
  return { node, unit, first, later };
});

/**
 * A server on the first revision, and a revision that needs values and names its image by tag: a
 * move to it waits on the registry while `pauseNext("resolve image")` holds it.
 */
const held = Effect.gen(function* () {
  const { node, unit } = yield* scene;
  yield* withNamedImage;
  const later = yield* revise(node, unit.recipeId ?? "", NEEDS.replace(IMAGE, NAMED));
  const lookup = yield* (yield* FakeEngine.FakeEngineControl).pauseNext("resolve image");
  return { node, unit, later, lookup };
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
        const token = yield* node
          .send(`/v1/units/${unit.id}/variables/APP_TOKEN/reveal`, {
            method: "POST",
            cookie: node.cookie,
          })
          .pipe(Effect.flatMap((sent) => as(Catalog.RevealedSecret)(sent.json)));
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

  it.effect("lets one of two moves at once land, and only its values", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later } = yield* scene;
        const { revision } = yield* unitOf(node, unit.id);
        const asked = (name: string) =>
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: {
              revision,
              recipeRevisionId: later,
              values: { APP_NAME: name, APP_TOKEN: `${name}-token` },
            },
          });
        const [first, second] = yield* Effect.all([asked("first"), asked("second")], {
          concurrency: "unbounded",
        });
        const answers = yield* jsonText([first.json, second.json]);
        const statuses = [first.status, second.status].toSorted((a, b) => a - b);
        assert.deepStrictEqual(statuses, [200, 409], answers);
        const won = first.status === 200 ? first : second;
        const change = yield* as(Catalog.UnitChange)(won.json);
        if (change.operationId !== null) yield* done(change.operationId);
        const name = won === first ? "first" : "second";
        const rows = yield* ownRows(unit.id);
        assert.deepStrictEqual(
          rows.find(([key]) => key === "APP_NAME"),
          ["APP_NAME", "value", name],
        );
        const tokens = yield* TestAccess.select`
          SELECT count(*) FROM variable WHERE unit_id = ${unit.id} AND key = 'APP_TOKEN'
        `;
        assert.deepStrictEqual(tokens, [[1]]);
        assert.strictEqual((yield* unitOf(node, unit.id)).config?.pinnedRecipeRevisionId, later);
      }),
    ),
  );

  it.effect("writes no default on a move where the project sets the key", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later } = yield* scene;
        const set = yield* node.send(`/v1/projects/${node.project.id}/variables`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            edits: [{ op: "set", key: "PGTZ", kind: "value", value: "CET", revision: null }],
          },
        });
        const setBody = yield* jsonText(set.json);
        assert.strictEqual(set.status, 200, setBody);
        yield* edited(node, unit.id, {
          recipeRevisionId: later,
          values: { APP_NAME: "shop", APP_TOKEN: SECRET },
        });
        const pgtz = yield* TestAccess.select`
          SELECT count(*) FROM variable WHERE unit_id = ${unit.id} AND key = 'PGTZ'
        `;
        assert.deepStrictEqual(pgtz, [[0]], "the project's CET is used, not the default UTC");
      }),
    ),
  );

  it.effect("answers a retried move as one, and a move with another secret busy", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later, lookup } = yield* held;
        const { revision } = yield* unitOf(node, unit.id);
        const asked = (values: Readonly<Record<string, string>>) =>
          node.send(`/v1/units/${unit.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision, recipeRevisionId: later, values },
          });
        const first = yield* asked({ APP_NAME: "shop", APP_TOKEN: "first-token" });
        const running = (yield* as(Catalog.UnitChange)(first.json)).operationId;
        assert.isNotNull(running);
        yield* Deferred.await(lookup.reached);

        // The same move again, its values in another order: a lost reply's retry.
        const retry = yield* asked({ APP_TOKEN: "first-token", APP_NAME: "shop" });
        yield* status(retry, 200);
        assert.strictEqual((yield* as(Catalog.UnitChange)(retry.json)).operationId, running);
        // Another secret, every plain value the same: another request.
        const other = yield* asked({ APP_NAME: "shop", APP_TOKEN: "second-token" });
        yield* status(other, 409);
        assert.deepInclude(other.json, { operations: [running] });

        yield* Deferred.succeed(lookup.release, undefined);
        if (running !== null) yield* done(running);
        assert.strictEqual((yield* reveal(node, unit.id, "APP_TOKEN")).value, "first-token");
      }),
    ),
  );

  it.effect("refuses a move whose values someone saved while it ran", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later, lookup } = yield* held;
        const sent = yield* move(node, unit.id, {
          recipeRevisionId: later,
          values: { APP_NAME: "mine", APP_TOKEN: SECRET },
        });
        const running = (yield* as(Catalog.UnitChange)(sent.json)).operationId;
        yield* Deferred.await(lookup.reached);
        const saved = yield* node.send(`/v1/units/${unit.id}/variables`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            edits: [{ op: "set", key: "APP_NAME", kind: "value", value: "theirs", revision: null }],
          },
        });
        yield* status(saved, 200);
        yield* Deferred.succeed(lookup.release, undefined);

        const end = yield* ended(running);
        assert.strictEqual(end.state, "failed");
        assert.include(end.error ?? "", "APP_NAME changed since the move was asked for");
        const told = yield* node.send(`/v1/operations/${end.id}`, { cookie: node.cookie });
        assert.nestedPropertyVal(told.json, "operation.problem.code", "stale_revision");
        const rows = yield* ownRows(unit.id);
        assert.deepStrictEqual(
          rows.filter(([key]) => key !== "POSTGRES_PASSWORD"),
          [["APP_NAME", "value", "theirs"]],
        );
        const now = yield* unitOf(node, unit.id);
        assert.strictEqual(now.config?.pinnedRecipeRevisionId, unit.config?.pinnedRecipeRevisionId);
      }),
    ),
  );

  it.effect("says why values for the revision the server is set to have nowhere to go", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, later } = yield* scene;
        const values = { APP_NAME: "shop", APP_TOKEN: SECRET };
        const json = { revision: unit.revision, recipeRevisionId: later, values };
        yield* edited(node, unit.id, { recipeRevisionId: later, values });

        // A retry whose first reply was lost: the server moved since it was read.
        const retried = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json,
        });
        yield* status(retried, 409);
        assert.strictEqual((yield* as(Problem)(retried.json)).code, "stale_revision");
        const again = yield* refused(
          move(node, unit.id, { recipeRevisionId: later, values: { APP_NAME: "other" } }),
          422,
        );
        assert.strictEqual(
          again.detail,
          "The server is already set to this revision, so the values have no move to go with. Change them in its variables.",
        );
      }),
    ),
  );
});
