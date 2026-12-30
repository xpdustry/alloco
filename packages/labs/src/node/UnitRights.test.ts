import { Access, Catalog, Ids } from "@alloco/contract";
import {
  as,
  inviteBob,
  MiB,
  refused,
  type Sent,
  signIn,
  answerText,
  bodyAs,
  mint,
  jsonText,
} from "@alloco/server/api/TestHttp.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { UnitChanges } from "@alloco/server/units/UnitChanges.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  created,
  done,
  edited,
  game,
  IMAGE,
  type Node,
  recipeRun,
  unitOf,
  onNode,
  status,
  revise,
  volumeIn,
} from "#TestNode.ts";

const tokenFor = (node: Node, grants: ReadonlyArray<Access.TokenGrant>) =>
  Effect.map(mint(node.send, node.cookie, grants), ({ secret }) => secret);

/** An app on `volume`, running. */
const appOn = (node: Node, name: string, volume: Ids.VolumeId) =>
  created(node, {
    name,
    kind: "app",
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    mounts: [{ volumeId: volume, target: "/srv" }],
    start: true,
  });

const APP = { kind: "app", process: { image: IMAGE, user: { uid: 1000, gid: 1000 } } } as const;

const Refused = Schema.Struct({
  detail: Schema.String,
  missing: Schema.Array(Access.MissingRight),
  extendUrl: Schema.optionalKey(Schema.String),
});

/** A 403's reason, what it names missing, and the link to add it when the owner holds it. */
const forbidden = Effect.fn("forbidden")(function* <R>(
  sending: Effect.Effect<{ readonly status: number; readonly json: unknown }, never, R>,
) {
  const sent = yield* sending;
  yield* status(sent, 403);
  return yield* as(Refused)(sent.json);
});

const processOf = (unit: Catalog.Unit) =>
  unit.config === null
    ? Effect.die("a config its caller may read")
    : Effect.succeed(unit.config.process);

/** Replaces `org`'s recipe policy as the node admin. */
const setPolicy = Effect.fn("setPolicy")(function* (node: Node, policy: Access.RecipePolicy) {
  const { organisation } = yield* node.send
    .get(`/api/orgs/${node.org}`, node.cookie)
    .pipe(bodyAs(Access.OrganisationSnapshot));
  return yield* node.send
    .put(`/api/orgs/${node.org}/recipe-policy`, node.cookie, {
      ...policy,
      revision: organisation.revision,
    })
    .pipe(bodyAs(Access.Organisation));
});

/** A second revision of the unit's recipe, and a recipe of its own nobody runs. */
const moreRecipes = Effect.fn("moreRecipes")(function* (node: Node, recipe: Ids.RecipeId) {
  const { recipe: current } = yield* node.send
    .get(`/api/recipes/${recipe}`, node.cookie)
    .pipe(bodyAs(Catalog.RecipeSnapshot));
  const { yaml } = current.latestRevision;
  const next = yield* revise(node, recipe, `${yaml}\n# next`);
  const unused = yield* node.send
    .post("/api/recipes", node.cookie, {
      slug: "unused",
      name: "Unused",
      yaml: yaml.replace("slug: paper", "slug: unused").replace("name: Paper", "name: Unused"),
    })
    .pipe(bodyAs(Catalog.Recipe));
  return { next, unused: unused.id };
});

/** A 404's body with the id it names blanked: what tells one missing thing from another. */
const concealed = Effect.fn("concealed")(function* <R>(
  sending: Effect.Effect<{ readonly status: number; readonly json: unknown }, never, R>,
  id: string,
) {
  const sent = yield* sending;
  yield* status(sent, 404);
  return (yield* answerText(sent.json)).replaceAll(id, "<id>");
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Unit rights", (it) => {
  it.effect("starts a created unit only with power.control on its project", () =>
    onNode(function* (node) {
      const builder = yield* node.send
        .post(`/api/orgs/${node.org}/roles`, node.cookie, {
          name: "Builder",
          permissions: [
            "volumes.manage",
            "settings.write",
            "servers.create",
            "servers.custom",
            "servers.delete",
            "projects.manage",
            "org.manage",
          ],
        })
        .pipe(bodyAs(Access.Role));
      const agent = yield* tokenFor(node, [
        { scope: Access.projectScope(node.project.id), roleId: builder.id },
      ]);
      const app = (name: string, start: boolean) =>
        node.send(`/api/projects/${node.project.id}/units`, {
          method: "POST",
          bearer: agent,
          json: {
            name,
            kind: "app",
            process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
            start,
          },
        });
      const started = yield* forbidden(app("lobby", true));
      assert.deepStrictEqual(started.missing, [
        {
          kind: "permission",
          permission: "power.control",
          scope: Access.projectScope(node.project.id),
        },
      ]);
      assert.isDefined(started.extendUrl, "its owner holds power.control there");
      const stopped = yield* app("lobby", false);
      yield* status(stopped, 201);
    }),
  );

  it.effect("resizes a server only with servers.resize, and edits the rest without it", () =>
    onNode(function* (node) {
      const unit = yield* created(node, { name: "lobby", ...APP });
      // Maintainer edits settings, never what spends the budget.
      const agent = yield* tokenFor(node, [
        { scope: Access.unitScope(unit.id), roleId: Access.MAINTAINER_ROLE_ID },
      ]);
      const patch = (json: Readonly<Record<string, unknown>>) =>
        Effect.flatMap(unitOf(node, unit.id), ({ revision }) =>
          node.send(`/api/units/${unit.id}`, {
            method: "PATCH",
            bearer: agent,
            json: { revision, ...json },
          }),
        );
      const grown = { ...unit.limits, memoryMiB: unit.limits.memoryMiB * 2 };
      const resized = yield* forbidden(patch({ limits: grown }));
      assert.deepStrictEqual(resized.missing, [
        { kind: "permission", permission: "servers.resize", scope: Access.unitScope(unit.id) },
      ]);
      assert.isDefined(resized.extendUrl, "its owner holds servers.resize there");
      // The panel sends the limits back as they are with every save.
      const renamed = yield* patch({ name: "hub", limits: unit.limits });
      yield* status(renamed, 200);
      const after = yield* unitOf(node, unit.id);
      assert.strictEqual(after.name, "hub");
      assert.deepStrictEqual(after.limits, unit.limits);
      // Host holds it, as the owner does.
      const host = yield* tokenFor(node, [
        { scope: Access.unitScope(unit.id), roleId: Access.HOST_ROLE_ID },
      ]);
      const grew = yield* node.send(`/api/units/${unit.id}`, {
        method: "PATCH",
        bearer: host,
        json: { revision: after.revision, limits: grown },
      });
      yield* status(grew, 200);
    }),
  );

  it.effect("starts a server only after siblings a token sees, keeping the order it has", () =>
    onNode(function* (node) {
      const paper = yield* created(node, { ...game(node), start: false });
      const lobby = yield* appOn(node, "lobby", node.volume.id);
      const agent = yield* tokenFor(node, [
        { scope: Access.unitScope(paper.id), roleId: Access.OWNER_ROLE_ID },
      ]);
      const order = (
        who: { readonly bearer: string } | { readonly cookie: string },
        after: ReadonlyArray<Ids.UnitId>,
      ) =>
        Effect.flatMap(unitOf(node, paper.id), (unit) =>
          node.send(`/api/units/${paper.id}`, {
            method: "PATCH",
            ...who,
            json: { revision: unit.revision, startsAfter: after },
          }),
        );
      const unseen = yield* refused(order({ bearer: agent }, [lobby.id]), 422);
      assert.strictEqual(unseen.code, "invalid_dependency");
      const missing = yield* Ids.make("unt");
      const nobody = yield* refused(order({ bearer: agent }, [missing]), 422);
      assert.strictEqual(
        unseen.detail.replaceAll(lobby.id, "<unit>"),
        nobody.detail.replaceAll(missing, "<unit>"),
        "a sibling it cannot see answers as no server at all",
      );

      // A start order someone else set stays through the token's edits, and goes if it drops it.
      const saved = Effect.fn("saved")(function* (answer: Sent) {
        yield* status(answer, 200);
      });
      yield* Effect.flatMap(order({ cookie: node.cookie }, [lobby.id]), saved);
      yield* Effect.flatMap(order({ bearer: agent }, [lobby.id]), saved);
      yield* Effect.flatMap(order({ bearer: agent }, []), saved);
      const again = yield* refused(order({ bearer: agent }, [lobby.id]), 422);
      assert.strictEqual(again.code, "invalid_dependency");
    }),
  );

  it.effect(
    "conceals a sibling from a token's power actions and edits as if it did not exist",
    () =>
      onNode(function* (node) {
        const paper = yield* created(node, game(node));
        const sibling = yield* appOn(node, "lobby", node.volume.id);
        const agent = yield* tokenFor(node, [
          { scope: Access.unitScope(paper.id), roleId: Access.OWNER_ROLE_ID },
        ]);
        const restart = (unit: string) =>
          node.send(`/api/units/${unit}/actions/restart`, { method: "POST", bearer: agent });
        const own = yield* restart(paper.id);
        assert.strictEqual(own.status, 200);
        const missing = yield* Ids.make("unt");
        const theirs = yield* concealed(restart(sibling.id), sibling.id);
        const nobody = yield* concealed(restart(missing), missing);
        assert.strictEqual(theirs, nobody);

        const edit = (unit: string) =>
          node.send(`/api/units/${unit}`, {
            method: "PATCH",
            bearer: agent,
            json: { revision: 1, name: "taken" },
          });
        const editedTheirs = yield* concealed(edit(sibling.id), sibling.id);
        const editedNobody = yield* concealed(edit(missing), missing);
        assert.strictEqual(editedTheirs, editedNobody);
      }),
  );

  it.effect(
    "walks a Host through a recipe server's life, and keeps them to recipes and their privileges",
    () =>
      onNode(function* (node) {
        const scope = Access.projectScope(node.project.id);
        yield* inviteBob(node.send, node.cookie, scope, Access.HOST_ROLE_ID);
        const bob = yield* signIn(node.send, "bob");
        const host = { ...node, cookie: bob };
        const paper = yield* created(host, {
          name: "paper",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ create: { name: "paper-world", capBytes: 64 * MiB }, target: "/data" }],
          start: true,
        });
        yield* edited(host, paper.id, { name: "paper-two", process: yield* processOf(paper) });
        const update = yield* recipeRun(host, paper.id, "update");
        yield* done(update);

        const lobby = yield* created(node, { name: "lobby", ...APP });
        const sameProcess = yield* processOf(lobby);
        const kept = yield* edited(host, lobby.id, { name: "lobby-two", process: sameProcess });
        const send = (path: string, method: "POST" | "PATCH" | "DELETE", json?: unknown) =>
          host.send(path, {
            method,
            cookie: host.cookie,
            ...(json === undefined ? {} : { json }),
          });
        const units = `/api/projects/${node.project.id}/units`;
        const refusals = yield* Effect.forEach(
          [
            send(units, "POST", { name: "raw", ...APP }),
            send(units, "POST", { name: "raw-game", kind: "game", process: APP.process }),
            send(`/api/units/${lobby.id}`, "PATCH", {
              revision: kept.revision,
              process: { ...sameProcess, cmd: ["serve", "--other"] },
            }),
            send(units, "POST", {
              name: "privileged",
              kind: "app",
              process: { ...APP.process, capAdd: ["CHOWN", "SETUID", "SETGID"] },
            }),
            send(`/api/units/${lobby.id}`, "PATCH", {
              revision: kept.revision,
              process: { ...sameProcess, capAdd: ["DAC_OVERRIDE"] },
            }),
            send(`/api/units/${lobby.id}`, "PATCH", {
              revision: kept.revision,
              process: { ...sameProcess, shmSizeBytes: 256 * MiB },
            }),
          ],
          (sending) => forbidden(sending),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          Arr.map(refusals, (refusal) => refusal.missing),
          Arr.map(refusals, () => [
            { kind: "permission", permission: "servers.custom", scope } as const,
          ]),
        );
        // Deleting a server takes no more for one that runs a custom image.
        for (const unit of [paper, lobby]) {
          const removed = yield* send(`/api/units/${unit.id}`, "DELETE");
          yield* status(removed, 202);
        }
      }),
  );

  it.effect("runs only the recipes an organisation allows, and keeps what already runs", () =>
    onNode(function* (node) {
      const paper = yield* created(node, game(node));
      const lobby = yield* created(node, { name: "lobby", ...APP });
      if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
      const { next, unused } = yield* moreRecipes(node, paper.recipeId);
      yield* inviteBob(node.send, node.cookie, Access.orgScope(node.org));
      const viewer = yield* signIn(node.send, "bob");
      const set = yield* setPolicy(node, { recipesOnly: true, allowedRecipeIds: [unused] });
      assert.deepStrictEqual(set.recipePolicy, { recipesOnly: true, allowedRecipeIds: [unused] });

      const units = `/api/projects/${node.project.id}/units`;
      const fresh = yield* refused(
        node.send.post(units, node.cookie, {
          ...game(node),
          name: "paper-two",
          mounts: [{ create: { name: "paper-two", capBytes: 64 * MiB }, target: "/data" }],
        }),
        409,
      );
      const moved = yield* refused(
        node.send.patch(`/api/units/${paper.id}`, node.cookie, {
          revision: paper.revision,
          recipeRevisionId: next,
        }),
        409,
      );
      assert.deepStrictEqual(
        [fresh.code, moved.code],
        ["recipe_not_allowed", "recipe_not_allowed"],
      );
      const custom = yield* forbidden(node.send.post(units, node.cookie, { name: "raw", ...APP }));
      assert.strictEqual(custom.detail, "This organisation only runs recipes.");
      const checked = yield* node.send
        .post("/api/checks", node.cookie, {
          checks: [{ action: "unit.custom", targets: { project: node.project.id } }],
        })
        .pipe(bodyAs(Access.CheckResult));
      assert.deepStrictEqual(checked.decisions, [
        {
          status: "deny",
          reason: "This organisation only runs recipes.",
          missing: [],
          extendUrl: null,
        },
      ]);

      yield* edited(node, paper.id, { name: "paper-kept" });
      const removed = yield* node.send.delete(`/api/units/${lobby.id}`, node.cookie);
      yield* status(removed, 202);

      const slugs = (cookie: string, query = "") =>
        node.send.get(`/api/recipes${query}`, cookie).pipe(
          bodyAs(Catalog.RecipeList),
          Effect.map((list) => Arr.map(list.recipes, (one) => one.slug)),
        );
      const everyRecipe = yield* slugs(node.cookie);
      const runnable = yield* slugs(node.cookie, `?organisationId=${node.org}`);
      assert.deepStrictEqual([everyRecipe, runnable], [["paper", "unused"], ["unused"]]);
      yield* setPolicy(node, { recipesOnly: false, allowedRecipeIds: [] });
      const viewed = yield* slugs(viewer);
      assert.deepStrictEqual(
        viewed,
        ["paper"],
        "a recipe a server here still runs, and none the organisation does not allow",
      );
      const hidden = yield* node.send.get(`/api/recipes/${unused}`, viewer);
      assert.strictEqual(hidden.status, 404);
    }),
  );

  it.effect("refuses a recipe server when a writer it did not lock appears before its commit", () =>
    onNode(function* (node) {
      const changes = yield* UnitChanges;
      const web = created(node, {
        name: "web",
        kind: "app",
        process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
        mounts: [{ volumeId: node.volume.id, target: "/srv" }],
        start: true,
      }).pipe(Effect.orDie);
      const context = yield* Effect.context<Effect.Services<typeof web>>();
      // Its install would stop every writer of the volume, so one that starts meanwhile is news.
      const create = yield* Effect.flip(
        changes.create(
          node.admin,
          node.project.id,
          {
            name: "paper",
            kind: "game",
            recipeRevisionId: node.revision,
            mounts: [{ volumeId: node.volume.id, target: "/data" }],
          },
          () => Effect.asVoid(Effect.provideContext(web, context)),
        ),
      );
      assert.strictEqual(create._tag, "Invalid");
      assert.include(create.message, "Another server started writing to these volumes");
    }),
  );

  it.effect("shows a node admin's token only the recipes its own grants' organisations see", () =>
    onNode(function* (node) {
      const paper = yield* created(node, game(node));
      if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
      const { unused } = yield* moreRecipes(node, paper.recipeId);
      yield* setPolicy(node, { recipesOnly: false, allowedRecipeIds: [] });
      const agent = yield* tokenFor(node, [
        { scope: Access.projectScope(node.project.id), roleId: Access.VIEWER_ROLE_ID },
      ]);
      const slugs = yield* node.send("/api/recipes", { bearer: agent }).pipe(
        bodyAs(Catalog.RecipeList),
        Effect.map((list) => Arr.map(list.recipes, (one) => one.slug)),
      );
      assert.deepStrictEqual(slugs, ["paper"], "the recipe a server it sees runs, and no other");
      const hidden = yield* node.send(`/api/recipes/${unused}`, { bearer: agent });
      assert.strictEqual(hidden.status, 404);
      const everything = yield* node.send
        .get("/api/recipes", node.cookie)
        .pipe(bodyAs(Catalog.RecipeList));
      assert.strictEqual(everything.recipes.length, 2, "its owner still sees every recipe");
    }),
  );

  it.effect("refuses to mount another project's volume, naming none of its servers", () =>
    onNode(function* (node) {
      const elsewhere = yield* node.send
        .post(`/api/orgs/${node.org}/projects`, node.cookie, { name: "elsewhere" })
        .pipe(bodyAs(Catalog.Project));
      const shared = yield* volumeIn(node, elsewhere.id, "shared");
      const message = `${shared.id} belongs to another project; a server mounts only its own project's volumes.`;
      const made = yield* refused(
        node.send.post(`/api/projects/${node.project.id}/units`, node.cookie, {
          ...game(node),
          mounts: [{ volumeId: shared.id, target: "/data" }],
        }),
        422,
      );
      assert.strictEqual(made.detail, message);

      const unit = yield* created(node, game(node));
      const edited = yield* refused(
        node.send.patch(`/api/units/${unit.id}`, node.cookie, {
          revision: unit.revision,
          mounts: [
            { volumeId: node.volume.id, target: "/data" },
            { volumeId: shared.id, target: "/shared" },
          ],
        }),
        422,
      );
      assert.strictEqual(edited.detail, message);

      const listed = yield* node.send
        .get(`/api/projects/${elsewhere.id}/volumes`, node.cookie)
        .pipe(Effect.flatMap((sent) => jsonText(sent.json)));
      assert.notInclude(listed, unit.id, "no server of another project mounts its volumes");
    }),
  );
});
