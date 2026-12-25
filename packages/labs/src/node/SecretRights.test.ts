/**
 * Editing a server's settings is not reading its secrets: every way a caller with `settings.write`
 * could store, replace, drop or read one back takes `secrets.manage` too, and says so at once.
 */
import { Access, Catalog, type Ids } from "@alloco/contract";
import * as TestAccess from "@alloco/server/access/TestAccess.ts";
import { answerText, as, Created, inviteBob, signIn } from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { booted, created, done, IMAGE, type Node, recipeOf, setUp, unitOf } from "#TestNode.ts";

type Permission = Access.Permission;

const RECIPE = `
slug: db
name: Database
kind: app
runtime:
  image: ${IMAGE}
  user: { uid: 1000, gid: 1000 }
volumes:
  - { name: data, target: /var/lib/postgresql }
variables:
  APP_NAME: { default: shop }
  APP_TOKEN: { secret: true }
  POSTGRES_PASSWORD: { secret: true, generate: { length: 32 } }
`;

const Refused = Schema.Struct({
  missing: Schema.Array(Access.MissingRight),
  extendUrl: Schema.optionalKey(Schema.String),
});

interface Sent {
  readonly status: number;
  readonly json: unknown;
}

const succeeds = Effect.fn("succeeds")(function* <E, R>(sending: Effect.Effect<Sent, E, R>) {
  const sent = yield* sending;
  const body = yield* answerText(sent.json);
  assert.isBelow(sent.status, 300, body);
  return sent.json;
});

/** A 403's missing permissions, and the link that adds them. */
const lacking = Effect.fn("lacking")(function* <E, R>(sending: Effect.Effect<Sent, E, R>) {
  const sent = yield* sending;
  const body = yield* answerText(sent.json);
  assert.strictEqual(sent.status, 403, body);
  const refused = yield* as(Refused)(sent.json);
  const missing = Arr.map(refused.missing, (right) =>
    right.kind === "permission" ? right.permission : right.kind,
  );
  return { missing, extendUrl: refused.extendUrl };
});

/** Bob, holding `permissions` on the node's organisation. */
const bobHolding = Effect.fn("bobHolding")(function* (
  node: Node,
  permissions: ReadonlyArray<Permission>,
) {
  const role = yield* node
    .send(`/v1/orgs/${node.org}/roles`, {
      method: "POST",
      cookie: node.cookie,
      json: { name: "Editor", permissions },
    })
    .pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
  yield* inviteBob(node.send, node.cookie, Access.orgScope(node.org), role.id);
  return { cookie: yield* signIn(node.send, "bob") };
});

/** The admin's token, holding `permissions` on the node's project. */
const tokenHolding = (node: Node, permissions: ReadonlyArray<Permission>) =>
  node
    .send("/v1/me/tokens", {
      method: "POST",
      cookie: node.cookie,
      json: {
        expiresAt: null,
        name: "agent",
        grants: Arr.map(permissions, (permission) => ({
          scope: Access.projectScope(node.project.id),
          permission,
        })),
      },
    })
    .pipe(
      Effect.flatMap((sent) => as(Created)(sent.json)),
      Effect.map(({ secret }) => ({ bearer: secret })),
    );

type Who = { readonly cookie: string } | { readonly bearer: string };

const posting = (node: Node, path: string) => (who: Who, json: unknown) =>
  node.send(path, { method: "POST", ...who, json });

const variablesOf = (node: Node, owner: string) =>
  node.send(`${owner}/variables`, { cookie: node.cookie }).pipe(
    Effect.flatMap((sent) =>
      as(Schema.Struct({ variables: Schema.Array(Catalog.Variable) }))(sent.json),
    ),
    Effect.map(({ variables }) => new Map(Arr.map(variables, (each) => [each.key, each] as const))),
  );

type Kind = "value" | "secret";

/** Edits `owner`'s variables as `who`, each against the revision that stands. */
const editing =
  (node: Node, owner: string) =>
  (who: Who, sets: Readonly<Record<string, readonly [Kind, string] | null>>) =>
    Effect.flatMap(variablesOf(node, owner), (current) =>
      node.send(`${owner}/variables`, {
        method: "POST",
        ...who,
        json: {
          edits: Arr.map(Object.entries(sets), ([key, set]) => {
            const revision = current.get(key)?.revision ?? null;
            return set === null
              ? { op: "remove", key, revision }
              : { op: "set", key, kind: set[0], value: set[1], revision };
          }),
        },
      }),
    );

/** A plain app holding one plain variable and one secret, on a project that holds each too. */
const appWithVariables = Effect.gen(function* () {
  const node = yield* setUp();
  const unit = yield* created(node, {
    name: "lobby",
    kind: "app",
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
    variables: [
      { key: "MODE", kind: "value", value: "survival" },
      { key: "TOKEN", kind: "secret", value: "hunter2-but-longer" },
    ],
  });
  const project = `/v1/projects/${node.project.id}`;
  yield* succeeds(
    editing(node, project)(node, {
      REGION: ["value", "eu"],
      SHARED: ["secret", "project-secret"],
    }),
  );
  return { node, unit, project };
});

const databaseOn = (node: Node, revision: Ids.RecipeRevisionId, more: object = {}) => ({
  name: "db",
  kind: "app",
  recipeRevisionId: revision,
  mounts: [{ volumeId: node.volume.id, target: "/var/lib/postgresql" }],
  ...more,
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Secret rights", (it) => {
  it.effect("takes each kind of variable an edit touches its own right", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit, project } = yield* appWithVariables;
        const bob = yield* bobHolding(node, ["settings.write"]);
        for (const [owner, plain, secret] of [
          [`/v1/units/${unit.id}`, "MODE", "TOKEN"],
          [project, "REGION", "SHARED"],
        ] as const) {
          const edit = editing(node, owner);
          for (const [what, sets] of [
            ["stores one", { FRESH: ["secret", "x"] }],
            ["replaces one", { [secret]: ["secret", "x"] }],
            ["turns one plain", { [secret]: ["value", "x"] }],
            ["turns a plain one secret", { [plain]: ["secret", "x"] }],
            ["removes one", { [secret]: null }],
            ["beside plain edits", { [plain]: ["value", "x"], [secret]: null }],
          ] as const) {
            const refused = yield* lacking(edit(bob, sets));
            assert.deepStrictEqual(refused.missing, ["secrets.manage"], `${owner} ${what}`);
          }
          const kept = yield* variablesOf(node, owner);
          assert.strictEqual(kept.get(plain)?.kind, "value", "a refused edit changes nothing");
          assert.strictEqual(kept.get(secret)?.kind, "secret");
          yield* succeeds(edit(bob, { [plain]: ["value", "changed"], ADDED: ["value", "x"] }));
          yield* succeeds(edit(bob, { ADDED: null }));
        }
      }),
    ),
  );

  it.effect("edits secrets alone with nothing but the right to them", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit } = yield* appWithVariables;
        const edit = editing(node, `/v1/units/${unit.id}`);
        const bob = yield* bobHolding(node, ["secrets.manage"]);
        yield* succeeds(edit(bob, { TOKEN: ["secret", "rotated"], FRESH: ["secret", "x"] }));
        yield* succeeds(edit(bob, { FRESH: null }));
        for (const sets of [
          { MODE: ["value", "creative"] },
          { TOKEN: ["value", "x"] },
          { MODE: ["secret", "x"] },
          { TOKEN: ["secret", "x"], MODE: null },
        ] as const) {
          const refused = yield* lacking(edit(bob, sets));
          assert.deepStrictEqual(refused.missing, ["settings.write"]);
        }
      }),
    ),
  );

  it.effect("asks a token for both rights at once, in one link", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit } = yield* appWithVariables;
        const edit = editing(node, `/v1/units/${unit.id}`);
        const reader = yield* tokenHolding(node, ["settings.read"]);
        const both = yield* lacking(edit(reader, { MODE: ["value", "x"], TOKEN: null }));
        assert.deepStrictEqual(both.missing, ["settings.write", "secrets.manage"]);
        assert.include(both.extendUrl, "settings.write");
        assert.include(both.extendUrl, "secrets.manage");

        // Which stored keys are secret is the settings' to show: whoever cannot read them is told
        // only what the edit itself says.
        const watcher = yield* tokenHolding(node, ["console.read"]);
        for (const key of ["TOKEN", "MODE"]) {
          const blind = yield* lacking(edit(watcher, { [key]: null }));
          assert.deepStrictEqual(blind.missing, ["settings.write"], key);
        }
        const naming = yield* lacking(edit(watcher, { TOKEN: ["secret", "x"] }));
        assert.deepStrictEqual(naming.missing, ["secrets.manage"]);
      }),
    ),
  );

  it.effect("creates a server without secrets, and takes the right to them to set one", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: RECIPE });
        const bob = yield* bobHolding(node, ["servers.create", "volumes.manage"]);
        const create = posting(node, `/v1/projects/${node.project.id}/units`);
        for (const more of [
          { values: { APP_TOKEN: "mine" } },
          { values: { POSTGRES_PASSWORD: "mine" } },
          { variables: [{ key: "EXTRA", kind: "secret", value: "mine" }] },
        ]) {
          const refused = yield* lacking(create(bob, databaseOn(node, revision, more)));
          assert.deepStrictEqual(refused.missing, ["secrets.manage"]);
        }
        // An empty value for a secret the recipe makes up leaves it to the recipe.
        const made = yield* succeeds(
          create(
            bob,
            databaseOn(node, revision, { values: { APP_NAME: "mine", POSTGRES_PASSWORD: "" } }),
          ),
        ).pipe(Effect.flatMap(as(Catalog.UnitChange)));
        if (made.operationId !== null) yield* done(made.operationId);
        const own = yield* variablesOf(node, `/v1/units/${made.unit.id}`);
        assert.strictEqual(own.get("POSTGRES_PASSWORD")?.kind, "secret", "made up all the same");
      }),
    ),
  );

  it.effect("moves a server's recipe, and takes the right to its secrets to set or drop one", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const revision = yield* recipeOf(node, { slug: "db", name: "Database", yaml: RECIPE });
        const unit = yield* created(node, databaseOn(node, revision));
        const later = yield* node
          .send(`/v1/recipes/${unit.recipeId}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { yaml: RECIPE.replace("default: shop", "default: store"), revision: 1 },
          })
          .pipe(
            Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)),
            Effect.map((recipe) => recipe.latestRevision.id),
          );
        // The server's own APP_NAME is a secret, though its recipe asks for no more than a value.
        yield* succeeds(
          editing(node, `/v1/units/${unit.id}`)(node, { APP_NAME: ["secret", "quiet"] }),
        );
        // A move is an update too: what is left to refuse is the secrets.
        const bob = yield* bobHolding(node, ["settings.write", "power.update"]);
        const move = (values: Readonly<Record<string, string>>) =>
          Effect.flatMap(unitOf(node, unit.id), ({ revision }) =>
            node.send(`/v1/units/${unit.id}`, {
              method: "PATCH",
              ...bob,
              json: { revision, recipeRevisionId: later, values },
            }),
          );
        for (const values of [{ APP_TOKEN: "mine" }, { APP_NAME: "seen" }]) {
          const refused = yield* lacking(move(values));
          assert.deepStrictEqual(refused.missing, ["secrets.manage"]);
        }
        const versions = yield* TestAccess.select`
          SELECT count(*) FROM secret_version WHERE key_name = 'APP_TOKEN'`;
        assert.deepStrictEqual(versions, [[0]], "a refused move seals nothing");
        const moved = yield* succeeds(move({})).pipe(Effect.flatMap(as(Catalog.UnitChange)));
        if (moved.operationId !== null) yield* done(moved.operationId);
        const now = yield* unitOf(node, unit.id);
        assert.strictEqual(now.config?.pinnedRecipeRevisionId, later);
      }),
    ),
  );

  it.effect("takes the right to a secret to write it into a managed file", () =>
    booted(
      Effect.gen(function* () {
        const { node, unit } = yield* appWithVariables;
        const edit = editing(node, `/v1/units/${unit.id}`);
        // Plain on the server, over the project's secret of that name.
        yield* succeeds(edit(node, { SHARED: ["value", "mine"] }));
        const bob = yield* bobHolding(node, ["settings.write"]);
        const files = `/v1/units/${unit.id}/managed-files`;
        const create = posting(node, files);
        const file = (content: string) => ({ target: "/etc/app.conf", content });

        const plain = yield* succeeds(create(bob, file("mode={{MODE}}\n"))).pipe(
          Effect.flatMap(as(Schema.Struct({ id: Schema.String, revision: Schema.Int }))),
        );
        const update = (who: Who, json: object) =>
          node.send(`${files}/${plain.id}`, { method: "PATCH", ...who, json });
        for (const [content, why] of [
          ["token={{TOKEN}}\n", "the server's own secret"],
          ["token={{SHARED}}\n", "the project's, that removing the server's own would let through"],
        ] as const) {
          const made = yield* lacking(create(bob, { ...file(content), target: "/etc/new.conf" }));
          assert.deepStrictEqual(made.missing, ["secrets.manage"], why);
          const changed = yield* lacking(update(bob, { content, revision: plain.revision }));
          assert.deepStrictEqual(changed.missing, ["secrets.manage"], why);
        }

        // One that holds a secret keeps its mode editable, and the secret can be taken out of it.
        yield* succeeds(update(node, { content: "token={{TOKEN}}\n", revision: plain.revision }));
        yield* succeeds(update(bob, { executable: true, revision: plain.revision + 1 }));
        yield* succeeds(update(bob, { content: "token=\n", revision: plain.revision + 2 }));

        const reader = yield* tokenHolding(node, ["settings.read"]);
        const both = yield* lacking(create(reader, file("token={{TOKEN}}\n")));
        assert.deepStrictEqual(both.missing, ["settings.write", "secrets.manage"]);
      }),
    ),
  );
});
