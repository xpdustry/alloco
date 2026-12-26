import { Access, Catalog, History, Ids } from "@alloco/contract";
import * as FakeEngine from "@alloco/runtime/engine/FakeEngine.ts";
import {
  answerText,
  as,
  Created,
  inviteBob,
  jsonText,
  makeVolume,
  MiB,
  refused,
  type Sent,
  signIn,
} from "@alloco/server/api/TestHttp.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { CommitCoordinator } from "@alloco/server/store/Commit.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { UnitChanges } from "@alloco/server/units/UnitChanges.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  booted,
  created,
  done,
  edited,
  game,
  IMAGE,
  type Node,
  recipeRun,
  setUp,
  unitOf,
} from "#TestNode.ts";

const tokenFor = (node: Node, grants: ReadonlyArray<Access.TokenGrant>) =>
  node
    .send("/v1/me/tokens", {
      method: "POST",
      cookie: node.cookie,
      json: { expiresAt: null, name: "agent", grants },
    })
    .pipe(
      Effect.flatMap((sent) => as(Created)(sent.json)),
      Effect.map((minted) => minted.secret),
    );

/** An app on `volume`, running. */
const appOn = (node: Node, name: string, volume: Ids.VolumeId) =>
  created(node, {
    name,
    kind: "app",
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    mounts: [{ volumeId: volume, target: "/srv" }],
    start: true,
  });

/** An image naming its user, so pinning a process from it runs a resolve-user worker. */
const NAMED = "ghcr.io/acme/named:1";

const withNamedImage = Effect.gen(function* () {
  const control = yield* FakeEngine.FakeEngineControl;
  yield* control.addImage(NAMED, { user: "appuser" });
  yield* control.setImageFile(NAMED, "/etc/passwd", "appuser:x:1001:1001::/app:/sbin/nologin\n");
  yield* control.setImageFile(NAMED, "/etc/group", "appgroup:x:1001:\n");
});

/** Sets `org` to run only recipes, behind the API's back. */
const onlyRecipes = (commits: CommitCoordinator["Service"], org: Ids.OrgId) =>
  commits
    .commit(
      WriteSql.use((sql) =>
        Effect.as(sql`UPDATE organisation SET recipes_only = 1 WHERE id = ${org}`, {
          result: undefined,
        }),
      ),
    )
    .pipe(Effect.orDie);

const APP = { kind: "app", process: { image: IMAGE, user: { uid: 1000, gid: 1000 } } } as const;

/** The role as a node in production has it: Maintainer, nearly, with no updates. */
const safeHostOf = (node: Node) =>
  node
    .send(`/v1/orgs/${node.org}/roles`, {
      method: "POST",
      cookie: node.cookie,
      json: {
        name: "Safe Host",
        permissions: [
          "console.read",
          "console.send",
          "power.control",
          "files.read",
          "files.write",
          "backups.manage",
          "settings.read",
          "settings.write",
          "secrets.manage",
          "network.forward",
          "members.read",
          "members.manage",
        ],
      },
    })
    .pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));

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
  const body = yield* answerText(sent.json);
  assert.strictEqual(sent.status, 403, body);
  return yield* as(Refused)(sent.json);
});

const processOf = (unit: Catalog.Unit) =>
  unit.config === null
    ? Effect.die("a config its caller may read")
    : Effect.succeed(unit.config.process);

/** Replaces `org`'s recipe policy as the node admin. */
const setPolicy = Effect.fn("setPolicy")(function* (node: Node, policy: Access.RecipePolicy) {
  const { organisation } = yield* node
    .send(`/v1/orgs/${node.org}`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Access.OrganisationSnapshot)(sent.json)));
  return yield* node
    .send(`/v1/orgs/${node.org}/recipe-policy`, {
      method: "PUT",
      cookie: node.cookie,
      json: { ...policy, revision: organisation.revision },
    })
    .pipe(Effect.flatMap((sent) => as(Access.Organisation)(sent.json)));
});

/** A second revision of the unit's recipe, and a recipe of its own nobody runs. */
const moreRecipes = Effect.fn("moreRecipes")(function* (node: Node, recipe: Ids.RecipeId) {
  const { recipe: current } = yield* node
    .send(`/v1/recipes/${recipe}`, { cookie: node.cookie })
    .pipe(Effect.flatMap((sent) => as(Catalog.RecipeSnapshot)(sent.json)));
  const yaml = current.latestRevision.yaml;
  const next = yield* node
    .send(`/v1/recipes/${recipe}`, {
      method: "PATCH",
      cookie: node.cookie,
      json: { yaml: `${yaml}\n# next`, revision: current.revision },
    })
    .pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
  const unused = yield* node
    .send("/v1/recipes", {
      method: "POST",
      cookie: node.cookie,
      json: {
        slug: "unused",
        name: "Unused",
        yaml: yaml.replace("slug: paper", "slug: unused").replace("name: Paper", "name: Unused"),
      },
    })
    .pipe(Effect.flatMap((sent) => as(Catalog.Recipe)(sent.json)));
  return { next: next.latestRevision.id, unused: unused.id };
});

/** A 404's body with the id it names blanked: what tells one missing thing from another. */
const concealed = Effect.fn("concealed")(function* <R>(
  sending: Effect.Effect<{ readonly status: number; readonly json: unknown }, never, R>,
  id: string,
) {
  const sent = yield* sending;
  const body = yield* answerText(sent.json);
  assert.strictEqual(sent.status, 404, body);
  return body.replaceAll(id, "<id>");
});

layer(TestStore.platform, { buildPerTest: true })("labs/node/Unit rights", (it) => {
  it.effect("refuses a blocked volume before creating, editing or restarting a server", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const { cookie, send, volume } = node;
        const app = yield* appOn(node, "reader", volume.id);
        const other = yield* created(node, { ...APP, name: "other", start: true });
        yield* TestStore.write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE volume SET interrupted_write = '{"operation":null}' WHERE id = ${volume.id}`,
          ),
        );
        const mounts = [{ volumeId: volume.id, target: "/srv", readOnly: true }];
        for (const request of [
          send(`/v1/projects/${node.project.id}/units`, {
            method: "POST",
            cookie,
            json: { ...APP, name: "new", mounts },
          }),
          send(`/v1/units/${other.id}`, {
            method: "PATCH",
            cookie,
            json: { revision: other.revision, mounts },
          }),
          send(`/v1/units/${app.id}/actions/restart`, { method: "POST", cookie }),
        ])
          assert.strictEqual((yield* refused(request, 409)).code, "volume_incomplete");
        assert.strictEqual((yield* unitOf(node, app.id)).observedState, "running");
        const before = yield* TestLifecycle.containerOf(other.id);
        yield* TestLifecycle.exits(before, { exitCode: 1 });
        yield* TestLifecycle.recorded;
        yield* TestClock.adjust("1 second");
        yield* TestLifecycle.recorded;
        assert.strictEqual((yield* unitOf(node, other.id)).observedState, "running");
        const after = yield* TestLifecycle.containerOf(other.id);
        assert.strictEqual(after, before);
      }),
    ),
  );

  it.effect("starts a created unit only with power.control on its project", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const builder = yield* node
          .send(`/v1/orgs/${node.org}/roles`, {
            method: "POST",
            cookie: node.cookie,
            json: {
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
            },
          })
          .pipe(Effect.flatMap((sent) => as(Access.Role)(sent.json)));
        const agent = yield* tokenFor(node, [
          { scope: Access.projectScope(node.project.id), roleId: builder.id },
        ]);
        const app = (name: string, start: boolean) =>
          node.send(`/v1/projects/${node.project.id}/units`, {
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
        const stoppedBody = yield* jsonText(stopped.json);
        assert.strictEqual(stopped.status, 201, stoppedBody);
      }),
    ),
  );

  it.effect("resizes a server only with servers.resize, and edits the rest without it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* created(node, { name: "lobby", ...APP });
        // Maintainer edits settings, never what spends the budget.
        const agent = yield* tokenFor(node, [
          { scope: Access.unitScope(unit.id), roleId: Access.MAINTAINER_ROLE_ID },
        ]);
        const patch = (json: Readonly<Record<string, unknown>>) =>
          Effect.flatMap(unitOf(node, unit.id), ({ revision }) =>
            node.send(`/v1/units/${unit.id}`, {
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
        const renamedBody = yield* jsonText(renamed.json);
        assert.strictEqual(renamed.status, 200, renamedBody);
        const after = yield* unitOf(node, unit.id);
        assert.strictEqual(after.name, "hub");
        assert.deepStrictEqual(after.limits, unit.limits);
        // Host holds it, as the owner does.
        const host = yield* tokenFor(node, [
          { scope: Access.unitScope(unit.id), roleId: Access.HOST_ROLE_ID },
        ]);
        const grew = yield* node.send(`/v1/units/${unit.id}`, {
          method: "PATCH",
          bearer: host,
          json: { revision: after.revision, limits: grown },
        });
        const grewBody = yield* jsonText(grew.json);
        assert.strictEqual(grew.status, 200, grewBody);
      }),
    ),
  );

  it.effect("refuses limits checked as unchanged once someone else has lowered them", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, { ...game(node), start: false });
        if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
        const { next } = yield* moreRecipes(node, paper.recipeId);
        const minted = yield* node
          .send("/v1/me/tokens", {
            method: "POST",
            cookie: node.cookie,
            json: {
              expiresAt: null,
              name: "editor",
              grants: Arr.map(["settings.write", "power.update"], (permission) => ({
                scope: Access.unitScope(paper.id),
                permission,
              })),
            },
          })
          .pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        const lowered = { ...paper.limits, cpuMillis: 250 };
        const changes = yield* UnitChanges;
        const runner = yield* OperationRunner;
        const lower = changes
          .update(node.admin, paper.id, { revision: paper.revision, limits: lowered })
          .pipe(
            Effect.flatMap(({ operationId }) =>
              operationId === null ? Effect.void : Effect.asVoid(done(operationId)),
            ),
            Effect.provideService(OperationRunner, runner),
            Effect.orDie,
          );
        const raced = yield* changes
          .update(
            { kind: "token", id: minted.token.id },
            paper.id,
            { revision: paper.revision + 1, recipeRevisionId: next, limits: paper.limits },
            () => lower,
          )
          .pipe(Effect.flip);
        assert.strictEqual(raced._tag, "Conflict");
        const after = yield* unitOf(node, paper.id);
        assert.deepStrictEqual(after.limits, lowered);
      }),
    ),
  );

  it.effect("keeps a Safe Host on a project at most what it holds, on itself and on others", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const safeHost = yield* safeHostOf(node);
        const project = Access.projectScope(node.project.id);
        const membership = yield* inviteBob(node.send, node.cookie, project, safeHost.id);
        const bob = yield* signIn(node.send, "bob");
        const moveSelf = (json: typeof Access.MembershipUpdate.Type) =>
          node.send(`/v1/memberships/${membership.id}`, { method: "PATCH", cookie: bob, json });
        for (const roleId of [Access.OWNER_ROLE_ID, Access.HOST_ROLE_ID]) {
          const sent = yield* moveSelf({ roleId });
          const body = yield* jsonText(sent.json);
          assert.strictEqual(sent.status, 403, `to ${roleId}: ${body}`);
        }
        const wider = yield* moveSelf({ scope: Access.orgScope(node.org) });
        const widerBody = yield* jsonText(wider.json);
        assert.strictEqual(wider.status, 403, widerBody);
        const invited = yield* node.send("/v1/invites", {
          method: "POST",
          cookie: bob,
          json: { scope: project, roleId: Access.OWNER_ROLE_ID },
        });
        const invitedBody = yield* jsonText(invited.json);
        assert.strictEqual(invited.status, 403, invitedBody);
        // Down is fine: nobody is kept from holding less.
        const down = yield* moveSelf({ roleId: Access.VIEWER_ROLE_ID });
        const downBody = yield* jsonText(down.json);
        assert.strictEqual(down.status, 200, downBody);
        const after = yield* moveSelf({ roleId: safeHost.id });
        assert.strictEqual(after.status, 403, "a Viewer cannot give itself its old role back");
      }),
    ),
  );

  it.effect("authorizes a safety backup through every server that uses the volume it copies", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* created(node, game(node));
        const agent = yield* tokenFor(node, [
          { scope: Access.unitScope(unit.id), roleId: Access.OWNER_ROLE_ID },
        ]);
        // The volume is the server's alone: owning the server takes its backup.
        const alone = yield* node.send(`/v1/units/${unit.id}/actions/update`, {
          method: "POST",
          bearer: agent,
        });
        const told = yield* answerText(alone.json);
        assert.strictEqual(alone.status, 202, told);
        const accepted = yield* as(Schema.Struct({ operationId: Ids.OperationId }))(alone.json);
        yield* done(accepted.operationId);
        // Shared with a server the token cannot see, it is the project's, and names nothing more.
        yield* appOn(node, "lobby", node.volume.id);
        const { decisions } = yield* node
          .send("/v1/checks", {
            method: "POST",
            bearer: agent,
            json: { checks: [{ action: "backup.create", targets: { volume: node.volume.id } }] },
          })
          .pipe(Effect.flatMap((sent) => as(Access.CheckResult)(sent.json)));
        assert.deepStrictEqual(
          Arr.map(decisions, (decision) => [decision.reason, decision.missing]),
          [
            [
              "The token lacks the rights for this. Its owner can add them. Another server uses this volume.",
              [
                {
                  kind: "permission",
                  permission: "files.write",
                  scope: Access.projectScope(node.project.id),
                },
              ],
            ],
          ],
        );
      }),
    ),
  );

  it.effect("holds a token to what its owner holds, with no link once the owner lacks it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const unit = yield* created(node, game(node));
        const scope = Access.unitScope(unit.id);
        const membership = yield* inviteBob(
          node.send,
          node.cookie,
          Access.orgScope(node.org),
          Access.OWNER_ROLE_ID,
        );
        const bob = yield* signIn(node.send, "bob");
        const { secret } = yield* node
          .send("/v1/me/tokens", {
            method: "POST",
            cookie: bob,
            json: {
              expiresAt: null,
              name: "bobs",
              grants: [{ scope, roleId: Access.OWNER_ROLE_ID }],
            },
          })
          .pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
        const restart = () =>
          node.send(`/v1/units/${unit.id}/actions/restart`, { method: "POST", bearer: secret });
        assert.strictEqual((yield* restart()).status, 200);

        const demoted = yield* node.send(`/v1/memberships/${membership.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: { roleId: Access.VIEWER_ROLE_ID },
        });
        const demotedBody = yield* answerText(demoted.json);
        assert.strictEqual(demoted.status, 200, demotedBody);
        const denial = yield* forbidden(restart());
        assert.deepStrictEqual(denial.missing, [
          { kind: "permission", permission: "power.control", scope },
        ]);
        assert.isUndefined(denial.extendUrl, "no link gives a token what its owner lacks");
        const read = yield* node.send(`/v1/units/${unit.id}`, { bearer: secret });
        assert.strictEqual(read.status, 200, "what both still hold, it does");
      }),
    ),
  );

  it.effect("starts a server only after siblings a token sees, keeping the order it has", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
            node.send(`/v1/units/${paper.id}`, {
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
          const body = yield* answerText(answer.json);
          assert.strictEqual(answer.status, 200, body);
        });
        yield* Effect.flatMap(order({ cookie: node.cookie }, [lobby.id]), saved);
        yield* Effect.flatMap(order({ bearer: agent }, [lobby.id]), saved);
        yield* Effect.flatMap(order({ bearer: agent }, []), saved);
        const again = yield* refused(order({ bearer: agent }, [lobby.id]), 422);
        assert.strictEqual(again.code, "invalid_dependency");
      }),
    ),
  );

  it.effect("answers an install that would stop a co-writer an agent cannot see as not found", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, { ...game(node), start: false });
        const sibling = yield* appOn(node, "lobby", node.volume.id);
        const agent = yield* tokenFor(node, [
          { scope: Access.unitScope(paper.id), roleId: Access.OWNER_ROLE_ID },
        ]);
        const sent = yield* node.send(`/v1/units/${paper.id}/actions/install`, {
          method: "POST",
          bearer: agent,
        });
        const body = yield* answerText(sent.json);
        assert.strictEqual(sent.status, 404, body);
        assert.notInclude(body, sibling.id, "a co-writer it cannot see is never named");
      }),
    ),
  );

  it.effect(
    "conceals a sibling from a token's power actions and edits as if it did not exist",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
          const paper = yield* created(node, game(node));
          const sibling = yield* appOn(node, "lobby", node.volume.id);
          const agent = yield* tokenFor(node, [
            { scope: Access.unitScope(paper.id), roleId: Access.OWNER_ROLE_ID },
          ]);
          const restart = (unit: string) =>
            node.send(`/v1/units/${unit}/actions/restart`, { method: "POST", bearer: agent });
          const own = yield* restart(paper.id);
          assert.strictEqual(own.status, 200);
          const missing = yield* Ids.make("unt");
          const theirs = yield* concealed(restart(sibling.id), sibling.id);
          const nobody = yield* concealed(restart(missing), missing);
          assert.strictEqual(theirs, nobody);

          const edit = (unit: string) =>
            node.send(`/v1/units/${unit}`, {
              method: "PATCH",
              bearer: agent,
              json: { revision: 1, name: "taken" },
            });
          const editedTheirs = yield* concealed(edit(sibling.id), sibling.id);
          const editedNobody = yield* concealed(edit(missing), missing);
          assert.strictEqual(editedTheirs, editedNobody);
        }),
      ),
  );

  it.effect(
    "walks a Host through a recipe server's life, and keeps them to recipes and their privileges",
    () =>
      booted(
        Effect.gen(function* () {
          const node = yield* setUp();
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
          const units = `/v1/projects/${node.project.id}/units`;
          const refusals = yield* Effect.forEach(
            [
              send(units, "POST", { name: "raw", ...APP }),
              send(units, "POST", { name: "raw-game", kind: "game", process: APP.process }),
              send(`/v1/units/${lobby.id}`, "PATCH", {
                revision: kept.revision,
                process: { ...sameProcess, cmd: ["serve", "--other"] },
              }),
              send(units, "POST", {
                name: "privileged",
                kind: "app",
                process: { ...APP.process, capAdd: ["CHOWN", "SETUID", "SETGID"] },
              }),
              send(`/v1/units/${lobby.id}`, "PATCH", {
                revision: kept.revision,
                process: { ...sameProcess, capAdd: ["DAC_OVERRIDE"] },
              }),
              send(`/v1/units/${lobby.id}`, "PATCH", {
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
            const removed = yield* send(`/v1/units/${unit.id}`, "DELETE");
            const removedBody = yield* answerText(removed.json);
            assert.strictEqual(removed.status, 202, removedBody);
          }
        }),
      ),
  );

  it.effect("moves a recipe server only with power.update, and files what each edit changed", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, game(node));
        if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
        const { next } = yield* moreRecipes(node, paper.recipeId);
        const scope = Access.unitScope(paper.id);
        // Safe Host edits settings, but updates nothing: another revision is an update.
        const safeHost = yield* safeHostOf(node);
        const agent = yield* tokenFor(node, [{ scope, roleId: safeHost.id }]);
        const moved = yield* forbidden(
          node.send(`/v1/units/${paper.id}`, {
            method: "PATCH",
            bearer: agent,
            json: { revision: paper.revision, recipeRevisionId: next },
          }),
        );
        assert.deepStrictEqual(moved.missing, [
          { kind: "permission", permission: "power.update", scope },
        ]);

        const grown = { ...paper.limits, memoryMiB: paper.limits.memoryMiB * 2 };
        yield* edited(node, paper.id, {
          recipeRevisionId: next,
          name: "paper-next",
          limits: grown,
        });
        const sent = yield* node.send(`/v1/history?scope=${scope}`, { cookie: node.cookie });
        const page = yield* as(History.HistoryPage)(sent.json);
        const filed = page.entries.filter((entry) => entry.verb === "unit.updated");
        assert.strictEqual(filed.length, 1);
        assert.deepStrictEqual(filed[0]?.detail, {
          memoryMiB: grown.memoryMiB,
          wasMemoryMiB: paper.limits.memoryMiB,
          name: "paper-next",
          wasName: "paper",
          revision: 2,
          wasRevision: 1,
        });
        assert.notStrictEqual(filed[0]?.actor, "system", "filed under whoever asked");
      }),
    ),
  );

  it.effect("runs only the recipes an organisation allows, and keeps what already runs", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, game(node));
        const lobby = yield* created(node, { name: "lobby", ...APP });
        if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
        const { next, unused } = yield* moreRecipes(node, paper.recipeId);
        yield* inviteBob(node.send, node.cookie, Access.orgScope(node.org));
        const viewer = yield* signIn(node.send, "bob");
        const set = yield* setPolicy(node, { recipesOnly: true, allowedRecipeIds: [unused] });
        assert.deepStrictEqual(set.recipePolicy, { recipesOnly: true, allowedRecipeIds: [unused] });

        const units = `/v1/projects/${node.project.id}/units`;
        const fresh = yield* refused(
          node.send(units, {
            method: "POST",
            cookie: node.cookie,
            json: {
              ...game(node),
              name: "paper-two",
              mounts: [{ create: { name: "paper-two", capBytes: 64 * MiB }, target: "/data" }],
            },
          }),
          409,
        );
        const moved = yield* refused(
          node.send(`/v1/units/${paper.id}`, {
            method: "PATCH",
            cookie: node.cookie,
            json: { revision: paper.revision, recipeRevisionId: next },
          }),
          409,
        );
        assert.deepStrictEqual(
          [fresh.code, moved.code],
          ["recipe_not_allowed", "recipe_not_allowed"],
        );
        const custom = yield* forbidden(
          node.send(units, { method: "POST", cookie: node.cookie, json: { name: "raw", ...APP } }),
        );
        assert.strictEqual(custom.detail, "This organisation only runs recipes.");
        const checked = yield* node
          .send("/v1/checks", {
            method: "POST",
            cookie: node.cookie,
            json: { checks: [{ action: "unit.custom", targets: { project: node.project.id } }] },
          })
          .pipe(Effect.flatMap((sent) => as(Access.CheckResult)(sent.json)));
        assert.deepStrictEqual(checked.decisions, [
          {
            status: "deny",
            reason: "This organisation only runs recipes.",
            missing: [],
            extendUrl: null,
          },
        ]);

        yield* edited(node, paper.id, { name: "paper-kept" });
        const removed = yield* node.send(`/v1/units/${lobby.id}`, {
          method: "DELETE",
          cookie: node.cookie,
        });
        const removedBody = yield* answerText(removed.json);
        assert.strictEqual(removed.status, 202, removedBody);

        const slugs = (cookie: string, query = "") =>
          node.send(`/v1/recipes${query}`, { cookie }).pipe(
            Effect.flatMap((sent) => as(Catalog.RecipeList)(sent.json)),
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
        const hidden = yield* node.send(`/v1/recipes/${unused}`, { cookie: viewer });
        assert.strictEqual(hidden.status, 404);
      }),
    ),
  );

  it.effect("refuses a recipe server when a writer it did not lock appears before its commit", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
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
    ),
  );

  it.effect("refuses a recipe update when a writer it did not lock joins one it did", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const changes = yield* UnitChanges;
        const game = yield* created(node, {
          name: "paper",
          kind: "game",
          recipeRevisionId: node.revision,
          mounts: [{ volumeId: node.volume.id, target: "/data" }],
        });
        const writer = (name: string) =>
          created(node, {
            name,
            kind: "app",
            process: { image: IMAGE, user: { uid: 1000, gid: 1000 } },
            mounts: [{ volumeId: node.volume.id, target: "/srv" }],
            start: true,
          }).pipe(Effect.orDie);
        // The update locks `web`; `api` starts writing after it read the volume's writers.
        yield* writer("web");
        const api = writer("api");
        const context = yield* Effect.context<Effect.Services<typeof api>>();
        const update = yield* Effect.flip(
          changes.runRecipe(node.admin, game.id, "update", () =>
            Effect.asVoid(Effect.provideContext(api, context)),
          ),
        );
        assert.strictEqual(update._tag, "Invalid");
        assert.include(update.message, "Another server started writing to these volumes");
      }),
    ),
  );

  it.effect("refuses a recipe the policy dropped between the request and its commit", () => {
    let flip: Effect.Effect<void> = Effect.void;
    let armed = false;
    return booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const commits = yield* CommitCoordinator;
        flip = commits
          .commit(
            WriteSql.use((sql) =>
              Effect.as(
                sql`UPDATE organisation SET allowed_recipe_ids_json = '[]' WHERE id = ${node.org}`,
                { result: undefined },
              ),
            ),
          )
          .pipe(Effect.orDie);
        const changes = yield* UnitChanges;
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
            () => flip,
          ),
        );
        assert.deepStrictEqual(
          [create._tag, "code" in create ? create.code : "none"],
          ["Conflict", "recipe_not_allowed"],
        );

        yield* setPolicy(node, { recipesOnly: false, allowedRecipeIds: null });
        const paper = yield* created(node, game(node));
        if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
        const { next } = yield* moreRecipes(node, paper.recipeId);
        const extra = yield* makeVolume(node.send, node.cookie, node.project.id, "extra");
        armed = true;
        const sent = yield* node.send(`/v1/units/${paper.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: {
            revision: paper.revision,
            recipeRevisionId: next,
            mounts: [
              { volumeId: node.volume.id, target: "/data" },
              { volumeId: extra.id, target: "/extra" },
            ],
          },
        });
        const { operationId } = yield* as(Catalog.UnitChange)(sent.json);
        if (operationId === null) return yield* Effect.die("a revision switch runs an operation");
        const ended = yield* (yield* OperationRunner).awaitOperation(operationId);
        assert.notStrictEqual(ended.state, "done");
        assert.include(ended.error ?? "", "does not run this recipe");
        const after = yield* unitOf(node, paper.id);
        assert.strictEqual(after.config?.pinnedRecipeRevisionId, node.revision);
      }),
      {
        onHelper: () =>
          armed
            ? Effect.andThen(
                Effect.sync(() => {
                  armed = false;
                }),
                Effect.as(flip, Option.none()),
              )
            : Effect.succeedNone,
      },
    );
  });

  it.effect("refuses a custom process the policy forbade before its operation wrote it", () => {
    let flip: Effect.Effect<void> = Effect.void;
    let armed = false;
    return booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const commits = yield* CommitCoordinator;
        flip = onlyRecipes(commits, node.org);
        const lobby = yield* created(node, { name: "lobby", ...APP });
        const process = yield* processOf(lobby);
        const extra = yield* makeVolume(node.send, node.cookie, node.project.id, "extra");
        armed = true;
        const sent = yield* node.send(`/v1/units/${lobby.id}`, {
          method: "PATCH",
          cookie: node.cookie,
          json: {
            revision: lobby.revision,
            process: { ...process, cmd: ["serve", "--other"] },
            mounts: [{ volumeId: extra.id, target: "/extra" }],
          },
        });
        const { operationId } = yield* as(Catalog.UnitChange)(sent.json);
        if (operationId === null) return yield* Effect.die("a process edit runs an operation");
        const runner = yield* OperationRunner;
        const edit = yield* runner.awaitOperation(operationId);
        assert.notStrictEqual(edit.state, "done");
        assert.include(edit.error ?? "", "This organisation only runs recipes.");
        const kept = yield* unitOf(node, lobby.id);
        assert.deepStrictEqual(kept.config?.process, process);

        yield* setPolicy(node, { recipesOnly: false, allowedRecipeIds: null });
        yield* withNamedImage;
        armed = true;
        const made = yield* node.send(`/v1/projects/${node.project.id}/units`, {
          method: "POST",
          cookie: node.cookie,
          json: {
            name: "named",
            kind: "app",
            process: { image: NAMED },
            mounts: [{ create: { name: "named-data", capBytes: 64 * MiB }, target: "/srv" }],
          },
        });
        const change = yield* as(Catalog.UnitChange)(made.json);
        if (change.operationId === null) return yield* Effect.die("a create runs an operation");
        const create = yield* runner.awaitOperation(change.operationId);
        assert.notStrictEqual(create.state, "done");
        assert.include(create.error ?? "", "This organisation only runs recipes.");
        const gone = yield* node.send(`/v1/units/${change.unit.id}`, { cookie: node.cookie });
        assert.strictEqual(gone.status, 404, "a refused create is undone");
        const volumes = yield* node
          .send(`/v1/projects/${node.project.id}/volumes`, { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => answerText(sent.json)));
        assert.notInclude(volumes, "named-data", "with the volume it created");
      }),
      {
        onHelper: () =>
          armed
            ? Effect.andThen(
                Effect.sync(() => {
                  armed = false;
                }),
                Effect.as(flip, Option.none()),
              )
            : Effect.succeedNone,
      },
    );
  });

  it.effect("shows a node admin's token only the recipes its own grants' organisations see", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const paper = yield* created(node, game(node));
        if (paper.recipeId === null) return yield* Effect.die("a game from a recipe");
        const { unused } = yield* moreRecipes(node, paper.recipeId);
        yield* setPolicy(node, { recipesOnly: false, allowedRecipeIds: [] });
        const agent = yield* tokenFor(node, [
          { scope: Access.projectScope(node.project.id), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const slugs = yield* node.send("/v1/recipes", { bearer: agent }).pipe(
          Effect.flatMap((sent) => as(Catalog.RecipeList)(sent.json)),
          Effect.map((list) => Arr.map(list.recipes, (one) => one.slug)),
        );
        assert.deepStrictEqual(slugs, ["paper"], "the recipe a server it sees runs, and no other");
        const hidden = yield* node.send(`/v1/recipes/${unused}`, { bearer: agent });
        assert.strictEqual(hidden.status, 404);
        const everything = yield* node
          .send("/v1/recipes", { cookie: node.cookie })
          .pipe(Effect.flatMap((sent) => as(Catalog.RecipeList)(sent.json)));
        assert.strictEqual(everything.recipes.length, 2, "its owner still sees every recipe");
      }),
    ),
  );
});
