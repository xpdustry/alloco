import { Access, Ids } from "@alloco/contract";
import { Permissions, TokenExtension } from "@alloco/contract/pure";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { Authenticator } from "./Authenticator.ts";
import { type Authorized, Authorizer, type Check, rightsChanged } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { ActionTargets } from "./Targets.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";
import { Users } from "./Users.ts";

type Restart = Authorized<"power.restart", ActionTargets["power.restart"]>;

/** A stand-in for a power operation: one History row per run, naming who ran it. */
const recordRestart = Effect.fn("recordRestart")(function* (proof: Restart) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* Ids.make("aud");
  yield* sql`
    INSERT INTO history_entry (id, at, actor, verb, unit_id)
    VALUES (${id}, 0, ${PrincipalLoader.actorKey(proof.actor)}, 'restarted', ${proof.targets.unit})
  `;
  return { result: PrincipalLoader.actorKey(proof.actor) };
});

const restart = Effect.fn("restart")(function* (
  principal: PrincipalLoader.Principal,
  unit: Ids.UnitId,
) {
  const authorizer = yield* Authorizer;
  return yield* authorizer.run(principal, "power.restart", { unit }, recordRestart);
});

/** Updates the node, as far as the authorizer can tell. */
const updateNode = (principal: PrincipalLoader.Principal) =>
  Effect.flatMap(Authorizer, (authorizer) =>
    authorizer.run(principal, "system.update", {}, () => Effect.succeed({ result: "updated" })),
  );

const restarts = Effect.map(
  TestAccess.select`SELECT actor FROM history_entry WHERE verb = 'restarted' ORDER BY at, seq`,
  Arr.map(([actor]) => String(actor)),
);

const { refusal } = TestAccess;

/** Reads a grant-extension link back as the page it opens would. */
const extension = (url: string | null | undefined) => {
  assert.isString(url);
  const parsed = new URL(url ?? "", "http://alloco.test");
  return TokenExtension.parse(parsed.pathname, parsed.search);
};

const VIEWER_ON = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

/** A token `admin` lets `holder` mint with `role` on the node, before taking that role back. */
const outgrown = Effect.fn("outgrown")(function* (
  admin: PrincipalLoader.Principal,
  holder: { readonly principal: PrincipalLoader.Principal; readonly person: Ids.PersonId },
  role: Ids.RoleId,
) {
  const memberships = yield* Memberships;
  const held = yield* memberships.grant(admin, {
    person: holder.person,
    scope: Access.NODE_SCOPE,
    role,
  });
  const agent = yield* TestAccess.agent(holder.principal, [
    { scope: Access.NODE_SCOPE, roleId: role },
  ]);
  yield* memberships.remove(admin, held.id);
  return agent;
});

/** Lena owns the organisation; her agent only views it. */
const scene = Effect.fn("scene")(function* ({ admin, org }: TestAccess.World) {
  const games = yield* TestAccess.project(org, "games");
  const paper = yield* TestAccess.unit(games, "paper");
  const lobby = yield* TestAccess.unit(games, "lobby");
  const lena = yield* TestAccess.join(admin, "lena", Access.orgScope(org), Access.OWNER_ROLE_ID);
  const agent = yield* TestAccess.agent(lena.principal, VIEWER_ON(org));
  return { games, paper, lobby, lena: lena.principal, lenaMembership: lena.membership, agent };
});

layer(TestStore.platform, { buildPerTest: true })("access/Authorizer", (it) => {
  it.effect("refuses the whole call when an additional check is denied", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { lena, paper, lobby } = yield* scene(world);
        const agent = yield* TestAccess.agent(lena, [
          ...VIEWER_ON(world.org),
          { scope: Access.unitScope(paper), roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const authorizer = yield* Authorizer;
        const primary = { action: "power.restart" as const, targets: { unit: paper } };
        const secondary = { action: "power.restart" as const, targets: { unit: lobby } };
        const actual = yield* authorizer.evaluate(agent, [primary, secondary]);
        const refused = yield* Effect.flip(
          authorizer.authorize(agent, primary.action, primary.targets, {
            additionalChecks: [secondary],
          }),
        );

        assert.deepStrictEqual(
          Arr.map(actual.decisions, (decision) => decision.status),
          ["allow", "deny"],
        );
        assert.strictEqual(refused._tag, "Forbidden");
        assert.deepStrictEqual(refused._tag === "Forbidden" ? refused.missing : [], [
          { kind: "permission", permission: "power.control", scope: Access.unitScope(lobby) },
        ]);
      }),
    ),
  );

  it.effect("types a proof to its action and targets, and offers no way to write one", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { paper } = yield* scene(world);
        const restarted = (proof: Restart) => proof.targets.unit;
        const deleted = (proof: Authorized<"unit.delete", ActionTargets["unit.delete"]>) =>
          proof.targets.unit;
        const restored = (proof: Authorized<"power.restart", ActionTargets["volume.restore"]>) =>
          proof.targets.volume;

        // @ts-expect-error -- a proof has a brand only access/Authorizer.ts can write: no literal is one.
        const forged: Restart = {
          actor: { kind: "system", reason: "forged" },
          action: "power.restart",
          targets: { unit: paper },
        };
        const seen = yield* authorizer.run(
          world.admin,
          "power.restart",
          { unit: paper },
          (proof) => {
            // @ts-expect-error -- a proof for power.restart does not authorize unit.delete.
            const crossed = deleted(proof);
            // @ts-expect-error -- the same action on other targets is another proof.
            const moved = restored(proof);
            return Effect.succeed({ result: [restarted(proof), crossed, moved, proof.actor.kind] });
          },
        );
        const mistargeted = authorizer.run(
          world.admin,
          "power.restart",
          // @ts-expect-error -- power.restart is authorized on a unit, not on an organisation.
          { org: world.org },
          () => Effect.succeed({ result: undefined }),
        );
        const refused = yield* refusal(mistargeted);

        assert.deepStrictEqual<ReadonlyArray<unknown>>(seen, [paper, paper, undefined, "person"]);
        assert.strictEqual(forged.action, "power.restart");
        assert.strictEqual(refused, "NotFound", "a restart with no unit lands nowhere");
      }),
    ),
  );

  it.effect("lets a token act inside its grants", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { lena, paper, games } = yield* scene(world);
        const operator = yield* TestAccess.agent(lena, [
          { scope: Access.projectScope(games), roleId: Access.OPERATOR_ROLE_ID },
        ]);
        const leveled = yield* TestAccess.agent(lena, [
          { scope: Access.unitScope(paper), permission: "power.control" },
          { scope: Access.unitScope(paper), permission: "power.update" },
        ]);
        const ran = yield* restart(operator, paper);
        const alsoRan = yield* restart(leveled, paper);
        const history = yield* restarts;
        assert.deepStrictEqual(
          [ran, alsoRan],
          [`token:${operator.id}`, `token:${leveled.id}`],
          "a role grant and a permission grant alike",
        );
        assert.deepStrictEqual(history, [`token:${operator.id}`, `token:${leveled.id}`]);
      }),
    ),
  );

  it.effect("refuses a token beyond its grants with the link its owner opens to add them", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, games, paper } = yield* scene(world);
        const volume = yield* TestAccess.volume(games, "world", [paper]);
        const before = yield* world.published;
        const refused = yield* Effect.flip(restart(agent, paper));
        const restoring = yield* Effect.flip(
          authorizer.run(agent, "volume.restore", { volume }, () =>
            Effect.succeed({ result: undefined }),
          ),
        );
        const history = yield* restarts;
        const published = yield* world.published;

        assert.strictEqual(refused._tag, "Forbidden");
        if (refused._tag !== "Forbidden") return;
        assert.strictEqual(
          refused.reason,
          "The token lacks the rights for this. Its owner can add them.",
        );
        assert.deepStrictEqual(refused.missing, [
          { kind: "permission", permission: "power.control", scope: Access.unitScope(paper) },
        ]);
        assert.deepStrictEqual(extension(refused.extendUrl), {
          tokenId: agent.id,
          add: [{ permission: "power.control", scope: Access.unitScope(paper) }],
          reason: null,
        });
        assert.deepStrictEqual(
          restoring._tag === "Forbidden" ? extension(restoring.extendUrl)?.add : restoring._tag,
          [
            { permission: "backups.manage", scope: Access.unitScope(paper) },
            { permission: "power.control", scope: Access.unitScope(paper) },
          ],
        );
        assert.deepStrictEqual(history, [], "nothing ran");
        assert.deepStrictEqual(TestAccess.since(before, published), [], "nothing was filed");
      }),
    ),
  );

  it.effect("names what every denied check lacks in one link, or none when one is beyond it", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, paper, lobby } = yield* scene(world);
        const call = (extra: ReadonlyArray<Check>) =>
          Effect.flip(
            authorizer.authorize(
              agent,
              "power.restart",
              { unit: paper },
              {
                additionalChecks: [
                  { action: "console.write", targets: { unit: paper } },
                  { action: "power.restart", targets: { unit: lobby } },
                  ...extra,
                ],
              },
            ),
          );
        const refused = yield* call([]);
        const beyondOwner = yield* call([{ action: "system.update", targets: {} }]);

        assert.strictEqual(refused._tag, "Forbidden");
        if (refused._tag !== "Forbidden") return;
        assert.strictEqual(refused.action, "power.restart");
        const lacking: ReadonlyArray<TokenExtension.Addition> = [
          { permission: "power.control", scope: Access.unitScope(paper) },
          { permission: "console.send", scope: Access.unitScope(paper) },
          { permission: "power.control", scope: Access.unitScope(lobby) },
        ];
        assert.deepStrictEqual(
          refused.missing,
          Arr.map(lacking, (right) => ({ kind: "permission" as const, ...right })),
        );
        assert.deepStrictEqual(extension(refused.extendUrl)?.add, lacking);
        assert.strictEqual(beyondOwner._tag, "Forbidden");
        if (beyondOwner._tag !== "Forbidden") return;
        assert.strictEqual(beyondOwner.action, "system.update", "the check no grant would lift");
        assert.strictEqual(beyondOwner.reason, "The token's owner lacks the rights for this.");
        assert.isUndefined(beyondOwner.extendUrl);
      }),
    ),
  );

  it.effect("says what every denied check lacks in its reason, not only the first", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { games, lena, paper, lobby } = yield* scene(world);
        // The token sees paper alone, so lobby's use of the shared volume is all it may be told.
        const agent = yield* TestAccess.agent(lena, [
          { scope: Access.unitScope(paper), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const shared = yield* TestAccess.volume(games, "shared", [paper, lobby]);
        const refused = yield* Effect.flip(
          authorizer.authorize(
            agent,
            "power.restart",
            { unit: paper },
            { additionalChecks: [{ action: "backup.create", targets: { volume: shared } }] },
          ),
        );
        assert.strictEqual(refused._tag, "Forbidden");
        if (refused._tag !== "Forbidden") return;
        assert.strictEqual(
          refused.reason,
          "The token lacks the rights for this. Its owner can add them. Another server uses this volume.",
        );
        assert.deepStrictEqual(extension(refused.extendUrl)?.add, [
          { permission: "power.control", scope: Access.unitScope(paper) },
          { permission: "files.write", scope: Access.projectScope(games) },
        ]);
      }),
    ),
  );

  it.effect("refuses a token beyond its owner without a link, and hides what it cannot see", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const organisations = yield* Organisations;
        const { agent, lena, lenaMembership } = yield* scene(world);
        const beta = yield* organisations.create(world.admin, {
          name: "beta",
          budget: TestAccess.BUDGET,
        });
        const distant = yield* TestAccess.project(beta.id, "far");
        const far = yield* TestAccess.unit(distant, "away");
        const lenaNode = yield* outgrown(
          world.admin,
          { principal: lena, person: lenaMembership.person.id },
          Access.NODE_VIEWER_ROLE_ID,
        );
        const adminAgent = yield* TestAccess.agent(world.admin, VIEWER_ON(world.org));

        const beyondOwner = yield* refusal(restart(agent, far));
        const budget = yield* Effect.flip(
          organisations.setBudget(agent, world.org, { ...TestAccess.BUDGET, revision: 1 }),
        );
        const nodeGrant = yield* Effect.flip(updateNode(lenaNode));
        const beyondOwn = yield* refusal(restart(adminAgent, far));
        const nodeForAdmin = yield* Effect.flip(updateNode(adminAgent));
        const checks = yield* authorizer.evaluate(agent, [
          { action: "org.setBudget", targets: { org: world.org } },
          { action: "power.restart", targets: { unit: far } },
        ]);

        assert.strictEqual(beyondOwner, "NotFound", "her owner sees nothing of it");
        assert.deepStrictEqual(
          budget._tag === "Forbidden"
            ? [budget.reason, budget.missing, budget.extendUrl]
            : budget._tag,
          [
            "The token's owner lacks the rights for this.",
            [{ kind: "permission", permission: "node.orgs", scope: Access.NODE_SCOPE }],
            undefined,
          ],
        );
        assert.deepStrictEqual(
          nodeGrant._tag === "Forbidden"
            ? [nodeGrant.missing, nodeGrant.extendUrl]
            : nodeGrant._tag,
          [
            [{ kind: "permission", permission: "node.settings", scope: Access.NODE_SCOPE }],
            undefined,
          ],
          "a Node grant is worth no more than its owner holds",
        );
        assert.strictEqual(
          beyondOwn,
          "NotFound",
          "her owner reaches it, her own grants do not: it is not there for the token",
        );
        assert.deepStrictEqual(
          nodeForAdmin._tag === "Forbidden" ? extension(nodeForAdmin.extendUrl) : nodeForAdmin._tag,
          {
            tokenId: adminAgent.id,
            add: [{ permission: "node.settings", scope: Access.NODE_SCOPE }],
            reason: null,
          },
          "the node is never hidden: the token is told what to add",
        );
        assert.deepStrictEqual(checks.decisions, [
          {
            status: "deny",
            reason: "The token's owner lacks the rights for this.",
            missing: [{ kind: "permission", permission: "node.orgs", scope: Access.NODE_SCOPE }],
            extendUrl: null,
          },
          {
            status: "deny",
            reason: "The target does not exist.",
            missing: [],
            extendUrl: null,
          },
        ]);
      }),
    ),
  );

  it.effect(
    "refuses a token handing out more than it holds as beyond its ceiling, with a link",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const users = yield* Users;
          const memberships = yield* Memberships;
          const { lena, paper } = yield* scene(world);
          const kim = yield* users.create(world.admin, {
            username: "kim",
            password: TestAccess.PASSWORD,
          });
          // A role inside her organisation is what lets Lena find Kim to give her another.
          yield* memberships.grant(world.admin, {
            person: kim.id,
            scope: Access.unitScope(paper),
            role: Access.VIEWER_ROLE_ID,
          });
          const inviter = yield* TestAccess.agent(lena, [
            ...VIEWER_ON(world.org),
            ...Arr.map(
              ["members.read", "members.manage", "roles.manage", "shares.manage"] as const,
              (permission) => ({ scope: Access.orgScope(world.org), permission }),
            ),
          ]);
          const grant = (role: Ids.RoleId) =>
            memberships.grant(inviter, {
              person: kim.id,
              scope: Access.orgScope(world.org),
              role,
            });
          const ceiling = yield* Effect.flip(grant(Access.OPERATOR_ROLE_ID));
          const granted = yield* grant(Access.VIEWER_ROLE_ID);

          assert.strictEqual(ceiling._tag, "GrantCeilingExceeded");
          if (ceiling._tag !== "GrantCeilingExceeded") return;
          const scope = Access.orgScope(world.org);
          const lacking = ["console.send", "power.control", "power.update", "files.write"] as const;
          assert.deepStrictEqual(
            ceiling.missing,
            Arr.map(lacking, (permission) => ({ kind: "permission", permission, scope })),
          );
          assert.deepStrictEqual(
            extension(ceiling.extendUrl)?.add,
            Arr.map(lacking, (permission) => ({ permission, scope })),
          );
          assert.strictEqual(granted.roleId, Access.VIEWER_ROLE_ID);
        }),
      ),
  );

  it.effect("lets a token update the node when both it and its owner may", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const nora = yield* TestAccess.staff(world.admin, "nora", Access.NODE_ADMIN_ROLE_ID);
        const delegate = yield* TestAccess.agent(nora.principal, [
          { scope: Access.NODE_SCOPE, roleId: Access.NODE_ADMIN_ROLE_ID },
        ]);
        const leveled = yield* TestAccess.agent(nora.principal, [
          { scope: Access.NODE_SCOPE, permission: "node.settings" },
        ]);
        const before = yield* Effect.all([updateNode(delegate), updateNode(leveled)], {
          concurrency: 1,
        });
        yield* memberships.update(world.admin, nora.membership.id, {
          role: Access.NODE_VIEWER_ROLE_ID,
        });
        const demoted = yield* Effect.all(
          [Effect.flip(updateNode(delegate)), Effect.flip(updateNode(leveled))],
          { concurrency: 1 },
        );
        yield* memberships.update(world.admin, nora.membership.id, {
          role: Access.NODE_ADMIN_ROLE_ID,
        });
        const restored = yield* updateNode(delegate);

        assert.deepStrictEqual(before, ["updated", "updated"]);
        assert.deepStrictEqual(
          Arr.map(demoted, (error) =>
            error._tag === "Forbidden" ? [error.reason, error.extendUrl] : error._tag,
          ),
          [
            ["The token's owner lacks the rights for this.", undefined],
            ["The token's owner lacks the rights for this.", undefined],
          ],
          "the token loses what its owner lost, at once",
        );
        assert.strictEqual(restored, "updated", "and holds it again once she does");
      }),
    ),
  );

  it.effect("caps a token granted more than its owner now holds by what she holds", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { games, lena, lenaMembership, paper } = yield* scene(world);
        const owner = yield* TestAccess.agent(lena, [
          { scope: Access.orgScope(world.org), roleId: Access.OWNER_ROLE_ID },
        ]);
        yield* memberships.update(world.admin, lenaMembership.id, {
          scope: Access.projectScope(games),
          role: Access.OPERATOR_ROLE_ID,
        });
        const ran = yield* restart(owner, paper);
        const authorizer = yield* Authorizer;
        const { decisions } = yield* authorizer.evaluate(owner, [
          { action: "config.write", targets: { scope: Access.unitScope(paper) } },
          { action: "project.create", targets: { org: world.org } },
        ]);

        assert.strictEqual(ran, `token:${owner.id}`, "what she still holds, it still does");
        assert.deepStrictEqual(
          Arr.map(decisions, ({ extendUrl, reason, status }) => [status, reason, extendUrl]),
          [
            ["deny", "The token's owner lacks the rights for this.", null],
            ["deny", "The token's owner lacks the rights for this.", null],
          ],
        );
      }),
    ),
  );

  it.effect("reads the caller's standing fresh in the transaction, never from the principal", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const memberships = yield* Memberships;
        const { lena, lenaMembership, paper } = yield* scene(world);
        const elsewhere = yield* authenticator.login("lena", TestAccess.PASSWORD);

        const asOwner = yield* restart(lena, paper);
        yield* memberships.remove(world.admin, lenaMembership.id);
        const withoutRole = yield* refusal(restart(lena, paper));
        yield* authenticator.logout(lena.id);
        const signedOut = yield* refusal(restart(lena, paper));
        const otherSession = yield* refusal(restart(elsewhere.principal, paper));
        yield* TestClock.adjust("30 days");
        const expired = yield* refusal(restart(elsewhere.principal, paper));

        assert.match(asOwner, /^person:per_/u);
        assert.strictEqual(withoutRole, "NotFound", "she sees nothing of it anymore");
        assert.strictEqual(signedOut, "Unauthenticated");
        assert.strictEqual(otherSession, "NotFound", "her other session is still signed in");
        assert.strictEqual(expired, "Unauthenticated");
      }),
    ),
  );

  it.effect("evaluates checks from one snapshot with the rules run uses, and changes nothing", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, games, lena, paper } = yield* scene(world);
        const volume = yield* TestAccess.volume(games, "world", [paper]);
        const checks = [
          { action: "power.restart", targets: { unit: paper } },
          { action: "power.read", targets: { unit: paper } },
          { action: "volume.restore", targets: { volume } },
          { action: "org.setBudget", targets: { org: world.org } },
          {
            action: "unit.delete",
            targets: { unit: Ids.UnitId.make(`unt_${TestAccess.NOWHERE}`) },
          },
        ] as const;
        const before = yield* world.published;
        const asAgent = yield* authorizer.evaluate(agent, checks);
        const asOwner = yield* authorizer.evaluate(lena, checks);
        const asAdmin = yield* authorizer.evaluate(world.admin, checks);
        const after = yield* world.published;
        const statuses = (result: Access.CheckResult) =>
          Arr.map(result.decisions, (decision) => decision.status);

        assert.deepStrictEqual(statuses(asAgent), ["deny", "allow", "deny", "deny", "deny"]);
        assert.deepStrictEqual(statuses(asOwner), ["allow", "allow", "allow", "deny", "deny"]);
        assert.deepStrictEqual(statuses(asAdmin), ["allow", "allow", "allow", "allow", "deny"]);
        assert.deepStrictEqual(
          Arr.map(asAgent.decisions, ({ extendUrl }) => (extendUrl === null ? null : "link")),
          ["link", null, "link", null, null],
          "a link only where its owner may do it",
        );
        assert.deepStrictEqual(asAgent.decisions[2]?.missing, [
          { kind: "permission", permission: "backups.manage", scope: Access.unitScope(paper) },
          { kind: "permission", permission: "power.control", scope: Access.unitScope(paper) },
        ]);
        assert.deepStrictEqual(
          extension(asAgent.decisions[2]?.extendUrl)?.add,
          [
            { permission: "backups.manage", scope: Access.unitScope(paper) },
            { permission: "power.control", scope: Access.unitScope(paper) },
          ],
          "the same link a refused call carries",
        );
        assert.isTrue(
          Arr.every(
            [...asOwner.decisions, ...asAdmin.decisions],
            ({ extendUrl }) => extendUrl === null,
          ),
          "a person is never offered one",
        );
        assert.strictEqual(asAgent.decisions[4]?.reason, "The target does not exist.");
        assert.match(asAgent.cursor, new RegExp(`:${before.length}$`, "u"));
        assert.deepStrictEqual(after, before);
      }),
    ),
  );

  it.effect(
    "tells the viewer what the caller holds on the node, a token's within its owner's",
    () =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const authorizer = yield* Authorizer;
          const { agent, lena, lenaMembership } = yield* scene(world);
          const watcher = yield* TestAccess.agent(world.admin, [
            { scope: Access.NODE_SCOPE, roleId: Access.NODE_VIEWER_ROLE_ID },
          ]);
          const overreach = yield* outgrown(
            world.admin,
            { principal: lena, person: lenaMembership.person.id },
            Access.NODE_ADMIN_ROLE_ID,
          );
          const viewed = (principal: PrincipalLoader.Principal) =>
            Effect.map(
              authorizer.read(principal, (viewer) =>
                Effect.succeed([viewer.node, viewer.organisationsSeen] as const),
              ),
              ({ value }) => value,
            );
          const [adminNode, adminSees] = yield* viewed(world.admin);
          const [lenaNode, lenaSees] = yield* viewed(lena);
          const [agentNode] = yield* viewed(agent);
          const [watcherNode, watcherSees] = yield* viewed(watcher);
          const [overreachNode, overreachSees] = yield* viewed(overreach);

          assert.deepStrictEqual(adminNode, Permissions.PERMISSION_IDS);
          assert.strictEqual(adminSees, "all");
          assert.deepStrictEqual([lenaNode, lenaSees], [[], new Set([world.org])]);
          assert.deepStrictEqual(agentNode, []);
          assert.deepStrictEqual(watcherNode, ["status.read", "node.read"]);
          assert.strictEqual(watcherSees, "all");
          assert.deepStrictEqual(
            [overreachNode, overreachSees],
            [[], new Set([world.org])],
            "a Node Admin grant whose owner holds nothing on the node",
          );
        }),
      ),
  );

  it.effect("says when the credential a stream was opened with ends", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const authenticator = yield* Authenticator;
        const tokens = yield* Tokens;
        const now = yield* Clock.currentTimeMillis;
        const session = yield* authenticator.login(TestAccess.ADMIN.username, TestAccess.PASSWORD);
        const brief = yield* tokens.mint(session.principal, {
          name: "brief",
          grants: VIEWER_ON(world.org),
          expiresAt: DateTime.makeUnsafe(now + 60 * 60 * 1000),
        });
        const forever = yield* TestAccess.agent(session.principal, VIEWER_ON(world.org));
        const ends = (principal: PrincipalLoader.Principal) =>
          Effect.map(
            authorizer.watch(principal, () => Effect.succeed("watched")),
            ({ expiresAt, value }) => [value, expiresAt] as const,
          );

        const watched = yield* Effect.forEach(
          [session.principal, { kind: "token", id: brief.token.id } as const, forever],
          ends,
          { concurrency: 1 },
        );
        assert.deepStrictEqual(watched, [
          ["watched", DateTime.toEpochMillis(session.expiresAt)],
          ["watched", now + 60 * 60 * 1000],
          ["watched", null],
        ]);
      }),
    ),
  );

  it.effect("drafts one rights change for whoever must re-read what they may do", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const draft = yield* rightsChanged({ scope: Access.NODE_SCOPE, resourceId: "mem_1" });
        assert.deepStrictEqual(draft, {
          type: "rights.changed",
          at: DateTime.makeUnsafe(now),
          scope: Access.NODE_SCOPE,
          resourceId: "mem_1",
          revision: null,
          data: {},
        });
      }),
    ),
  );

  it.effect("runs alloco's own actions as the system, with the reason in the proof", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { paper } = yield* scene(world);
        const actor = yield* authorizer.runSystem(
          "crash halt",
          "power.stop",
          { unit: paper },
          (proof) => Effect.succeed({ result: [proof.actor, proof.action, proof.targets] }),
        );
        assert.deepStrictEqual(actor, [
          { kind: "system", reason: "crash halt" },
          "power.stop",
          { unit: paper },
        ]);
      }),
    ),
  );

  it.effect("refuses conflicting target fields as a target that does not exist", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { games, lobby, paper } = yield* scene(world);
        const checked = yield* authorizer.evaluate(world.admin, [
          { action: "power.restart", targets: { scope: Access.unitScope(paper), unit: lobby } },
          { action: "power.restart", targets: { unit: paper, project: games } },
          { action: "power.restart", targets: { scope: Access.unitScope(paper), unit: paper } },
        ]);
        assert.deepStrictEqual(
          Arr.map(checked.decisions, (decision) => [decision.status, decision.reason]),
          [
            ["deny", "The target does not exist."],
            ["deny", "The target does not exist."],
            ["allow", null],
          ],
        );
      }),
    ),
  );

  it.effect.each(["token", "target", "place"] as const)(
    "refuses a token's call after losing its %s",
    (loss) =>
      TestAccess.world((world) =>
        Effect.gen(function* () {
          const tokens = yield* Tokens;
          const { lena, paper } = yield* scene(world);
          const agent = yield* TestAccess.agent(lena, [
            { scope: Access.orgScope(world.org), roleId: Access.OPERATOR_ROLE_ID },
          ]);
          if (loss === "token") {
            yield* tokens.revoke(lena, agent.id);
          } else {
            const commits = yield* CommitCoordinator;
            const organisations = yield* Organisations;
            const other = yield* organisations.create(world.admin, {
              name: "elsewhere",
              budget: TestAccess.BUDGET,
            });
            const destination = yield* TestAccess.project(other.id, "destination");
            yield* commits.commit(
              SqlClient.SqlClient.use((sql) =>
                Effect.as(
                  loss === "target"
                    ? sql`UPDATE unit SET deleted_at = 1 WHERE id = ${paper}`
                    : sql`UPDATE unit SET project_id = ${destination} WHERE id = ${paper}`,
                  { result: undefined },
                ),
              ),
            );
          }
          const refused = yield* refusal(restart(agent, paper));
          assert.strictEqual(refused, loss === "token" ? "Unauthenticated" : "NotFound");
          const history = yield* restarts;
          assert.deepStrictEqual(history, []);
        }),
      ),
  );
});
