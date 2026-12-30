/** What a call is told through the database; the rules themselves are in `PermissionRules.test.ts`. */
import { Access, Ids, Permissions, TokenExtension } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import type { Forbidden } from "./AccessErrors.ts";
import { Authenticator } from "./Authenticator.ts";
import { type ActionTargets, type Authorized, Authorizer, type Check } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import { Organisations } from "./Organisations.ts";
import * as PrincipalLoader from "./PrincipalLoader.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";

const { answers, refusal, refuses } = TestAccess;

const VIEWER_ON = (org: Ids.OrgId): Access.TokenGrant => ({
  scope: Access.orgScope(org),
  roleId: Access.VIEWER_ROLE_ID,
});

/** A stand-in for a power operation: one History row for each run, naming who ran it. */
const restart = Effect.fn("restart")(function* (principal: Principal, unit: Ids.UnitId) {
  const authorizer = yield* Authorizer;
  return yield* authorizer.run(principal, "power.restart", { unit }, (proof) =>
    Effect.gen(function* () {
      const sql = yield* WriteSql;
      const id = yield* Ids.make("aud");
      const actor = PrincipalLoader.actorKey(proof.actor);
      yield* sql`
        INSERT INTO history_entry (id, at, actor, verb, unit_id)
        VALUES (${id}, 0, ${actor}, 'restarted', ${proof.targets.unit})
      `;
      return { result: actor };
    }),
  );
});

const restarts = Effect.map(
  TestAccess.select`SELECT actor FROM history_entry WHERE verb = 'restarted' ORDER BY seq`,
  (rows) => rows.flat(),
);

/** The right `permission` is, as a refusal and its link name it. */
const right = (
  permission: Permissions.PermissionId,
  scope: Access.Scope,
): Access.TokenPermissionGrant => ({ permission, scope });
const missing = (rights: ReadonlyArray<Access.TokenPermissionGrant>) =>
  rights.map((each) => ({ kind: "permission" as const, ...each }));

/** Reads a link back as the page it opens does. */
const extension = (url: string | null | undefined) => {
  if (url === null || url === undefined) return undefined;
  const { pathname, search } = new URL(url, "http://alloco.test");
  return TokenExtension.parse(pathname, search);
};

/** What a refused call is told. */
const told = <
  A,
  E extends { readonly _tag: string } & Partial<
    Pick<Forbidden, "action" | "extendUrl" | "missing" | "reason">
  >,
  R,
>(
  call: Effect.Effect<A, E, R>,
) =>
  Effect.map(Effect.flip(call), ({ _tag, action, extendUrl, missing: lacking, reason }) => ({
    _tag,
    action,
    reason,
    missing: lacking,
    link: extension(extendUrl)?.add,
  }));

/** Lena owns the organisation; her agent only views it. */
const scene = Effect.fn("scene")(function* ({ admin, org }: TestAccess.World) {
  const organisations = yield* Organisations;
  const games = yield* TestAccess.project(org, "games");
  const paper = yield* TestAccess.unit(games, "paper");
  const lobby = yield* TestAccess.unit(games, "lobby");
  const beta = yield* organisations.create(admin, { name: "beta", budget: TestAccess.BUDGET });
  const distant = yield* TestAccess.project(beta.id, "far");
  const far = yield* TestAccess.unit(distant, "away");
  const lena = yield* TestAccess.join(admin, "lena", Access.orgScope(org), Access.OWNER_ROLE_ID);
  const agent = yield* TestAccess.agent(lena.principal, [VIEWER_ON(org)]);
  return {
    games,
    paper,
    lobby,
    distant,
    far,
    lena: lena.principal,
    lenaId: lena.person.id,
    lenaMembership: lena.membership.id,
    agent,
    onPaper: Access.unitScope(paper),
    onLobby: Access.unitScope(lobby),
  };
});

layer(TestStore.platform, { buildPerTest: true })("access/Authorizer", (it) => {
  it.effect("allows on many servers at once what it allows on each", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, far, lena, lobby, onPaper, paper } = yield* scene(world);
        const narrow = yield* TestAccess.agent(lena, [right("status.read", onPaper)]);
        const gone = yield* Ids.make("unt");
        const units = [paper, lobby, far, gone];
        const seen = [];
        for (const principal of [world.admin, lena, agent, narrow]) {
          for (const action of ["power.read", "network.read", "config.read"] as const) {
            const { value } = yield* authorizer.read(
              principal,
              Effect.fnUntraced(function* (viewer) {
                const each = yield* Effect.filter(units, (unit) =>
                  viewer.allows(
                    action,
                    action === "power.read" ? { unit } : { scope: Access.unitScope(unit) },
                  ),
                );
                return { each, together: [...(yield* viewer.allowedUnits(action, units))] };
              }),
            );
            assert.deepStrictEqual(value.together, value.each);
            seen.push(value.each.length);
          }
        }
        assert.deepStrictEqual(seen, [3, 3, 3, 2, 2, 2, 2, 2, 2, 1, 1, 0]);
      }),
    ),
  );

  it.effect("runs what a token holds, and refuses the rest with a link before anything runs", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, lena, onPaper, paper } = yield* scene(world);
        const operator = yield* TestAccess.agent(lena, [right("power.control", onPaper)]);
        const before = yield* world.published;
        const refused = yield* told(restart(agent, paper));
        yield* answers(restarts, []);
        yield* answers(world.published, before);
        const expected = [right("power.control", onPaper)];
        assert.deepStrictEqual(refused, {
          _tag: "Forbidden",
          action: "power.restart",
          reason: "The token lacks the rights for this. Its owner can add them.",
          missing: missing(expected),
          link: expected,
        });
        const read = yield* told(
          authorizer.read(agent, (viewer) => viewer.require("power.restart", { unit: paper })),
        );
        assert.deepStrictEqual(read, refused, "a read is refused as the call is");

        yield* restart(operator, paper);
        yield* answers(restarts, [`token:${operator.id}`]);
      }),
    ),
  );

  it.effect("refuses all of a call for one denied check, naming what every check lacks", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, games, lena, lobby, onLobby, onPaper, paper } = yield* scene(world);
        const onlyPaper = yield* TestAccess.agent(lena, [
          { scope: onPaper, roleId: Access.VIEWER_ROLE_ID },
        ]);
        const operator = yield* TestAccess.agent(lena, [
          VIEWER_ON(world.org),
          right("power.control", onPaper),
        ]);
        const shared = yield* TestAccess.volume(games, "shared", [paper, lobby]);
        const restarting: Check = { action: "power.restart", targets: { unit: paper } };
        let ran = 0;
        const refused = (principal: Principal, ...more: ReadonlyArray<Check>) =>
          told(
            authorizer.runNeeding(
              principal,
              () => Effect.succeed([restarting, ...more]),
              () => Effect.sync(() => ({ result: (ran += 1) })),
            ),
          );
        const onOther: Check = { action: "power.restart", targets: { unit: lobby } };

        const second = yield* refused(operator, onOther);
        assert.deepStrictEqual(second.link, [right("power.control", onLobby)]);

        const all = [
          right("power.control", onPaper),
          right("console.send", onPaper),
          right("power.control", onLobby),
        ];
        const writing: Check = { action: "console.write", targets: { unit: paper } };
        const every = yield* refused(agent, writing, onOther);
        assert.deepStrictEqual([every.missing, every.link], [missing(all), all]);

        const beyondOwner = yield* refused(agent, writing, {
          action: "system.update",
          targets: {},
        });
        assert.deepStrictEqual(
          [beyondOwner.action, beyondOwner.reason, beyondOwner.link],
          ["system.update", "The token's owner lacks the rights for this.", undefined],
          "the check no grant would lift",
        );

        const hidden = yield* refused(onlyPaper, {
          action: "backup.create",
          targets: { volume: shared },
        });
        assert.strictEqual(
          hidden.reason,
          "The token lacks the rights for this. Its owner can add them. Another server uses this volume.",
        );
        assert.deepStrictEqual(hidden.link, [
          right("power.control", onPaper),
          right("files.write", Access.projectScope(games)),
        ]);
        assert.strictEqual(ran, 0);
      }),
    ),
  );

  it.effect("types a proof to its action and targets, and offers no way to write one", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { paper } = yield* scene(world);
        type Proof<A extends Access.Action> = Authorized<A, ActionTargets[A]>;
        const deleted = (proof: Proof<"unit.delete">) => proof.targets.unit;

        // @ts-expect-error -- a proof has a brand only access/Authorizer.ts can write: no literal is one.
        const forged: Proof<"power.restart"> = {
          actor: { kind: "system", reason: "forged" },
          action: "power.restart",
          targets: { unit: paper },
        };
        assert.strictEqual(forged.action, "power.restart");
        yield* authorizer.run(world.admin, "power.restart", { unit: paper }, (proof) => {
          // @ts-expect-error -- a proof for power.restart does not authorize unit.delete.
          const crossed = deleted(proof);
          return Effect.succeed({ result: crossed });
        });
        const nowhere = yield* refusal(
          authorizer.run(
            world.admin,
            "power.restart",
            // @ts-expect-error -- power.restart is authorized on a unit, not on an organisation.
            { org: world.org },
            () => Effect.succeed({ result: undefined }),
          ),
        );
        assert.strictEqual(nowhere, "NotFound");
        const system = yield* authorizer.runSystem(
          "crash halt",
          "power.stop",
          { unit: paper },
          (proof) => Effect.succeed({ result: proof.actor }),
        );
        assert.deepStrictEqual(system, { kind: "system", reason: "crash halt" });
      }),
    ),
  );

  it.effect("refuses a token handing out more than it holds, with a link", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const memberships = yield* Memberships;
        const { lena, onPaper } = yield* scene(world);
        const kim = yield* TestAccess.join(world.admin, "kim", onPaper, Access.VIEWER_ROLE_ID);
        const scope = Access.orgScope(world.org);
        const inviter = yield* TestAccess.agent(lena, [
          VIEWER_ON(world.org),
          right("members.read", scope),
          right("members.manage", scope),
        ]);
        const grant = (role: Ids.RoleId) =>
          memberships.grant(inviter, { person: kim.person.id, scope, role });
        const ceiling = yield* told(grant(Access.OPERATOR_ROLE_ID));
        const lacking = (
          ["console.send", "power.control", "power.update", "files.write"] as const
        ).map((permission) => right(permission, scope));
        assert.strictEqual(ceiling._tag, "GrantCeilingExceeded");
        assert.deepStrictEqual([ceiling.missing, ceiling.link], [missing(lacking), lacking]);
        yield* grant(Access.VIEWER_ROLE_ID);
      }),
    ),
  );

  it.effect.each([
    { lost: "her role", lena: "NotFound", agent: "NotFound" },
    { lost: "part of her role", lena: "Forbidden", agent: "Forbidden" },
    { lost: "her session", lena: "Unauthenticated", agent: "allowed" },
    { lost: "her account", lena: "Unauthenticated", agent: "Unauthenticated" },
    { lost: "her token", lena: "allowed", agent: "Unauthenticated" },
    { lost: "the server", lena: "NotFound", agent: "NotFound" },
    { lost: "the server's project", lena: "NotFound", agent: "NotFound" },
    { lost: "a month", lena: "Unauthenticated", agent: "allowed" },
  ] as const)("decides on what is held in the transaction, after Lena loses $lost", (expected) =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const memberships = yield* Memberships;
        const tokens = yield* Tokens;
        const { distant, lena, lenaId, lenaMembership, paper } = yield* scene(world);
        const agent = yield* TestAccess.agent(lena, [
          { scope: Access.orgScope(world.org), roleId: Access.OWNER_ROLE_ID },
        ]);
        const viewer = { role: Access.VIEWER_ROLE_ID };
        const losing = {
          "her role": memberships.remove(world.admin, lenaMembership),
          "part of her role": memberships.update(world.admin, lenaMembership, viewer),
          "her session": authenticator.logout(lena.id),
          "her account": TestStore.write(
            WriteSql.use((sql) => sql`UPDATE person SET disabled_at = 1 WHERE id = ${lenaId}`),
          ),
          "her token": tokens.revoke(lena, agent.id),
          "the server": TestStore.write(
            WriteSql.use((sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${paper}`),
          ),
          "the server's project": TestStore.write(
            WriteSql.use((sql) => sql`UPDATE unit SET project_id = ${distant} WHERE id = ${paper}`),
          ),
          "a month": TestClock.adjust("30 days"),
        };
        yield* restart(lena, paper);
        yield* restart(agent, paper);
        yield* losing[expected.lost];
        yield* refuses(expected.lena, restart(lena, paper));
        yield* refuses(expected.agent, restart(agent, paper));
      }),
    ),
  );

  it.effect("refuses a disabled account's credentials themselves, though none was revoked", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const tokens = yield* Tokens;
        const session = yield* authenticator.login(TestAccess.ADMIN.username, TestAccess.PASSWORD);
        const { secret } = yield* tokens.mint(world.admin, {
          expiresAt: null,
          name: "agent",
          grants: [VIEWER_ON(world.org)],
        });
        const cookie = authenticator.authenticateCookie(session.secret);
        const bearer = authenticator.authenticateBearer(Redacted.make(secret));
        yield* cookie;
        yield* bearer;
        yield* TestStore.write(WriteSql.use((sql) => sql`UPDATE person SET disabled_at = 1`));
        yield* answers(refusal(cookie), "Unauthenticated");
        yield* answers(refusal(bearer), "Unauthenticated");
      }),
    ),
  );

  it.effect("evaluates checks by the rules run uses, and changes nothing", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const { agent, far, games, lena, lenaMembership, lobby, onPaper, paper } =
          yield* scene(world);
        const volume = yield* TestAccess.volume(games, "world", [paper]);
        const nowhere = Ids.UnitId.make(`unt_${TestAccess.NOWHERE}`);
        const checks: ReadonlyArray<Access.Check> = [
          { action: "power.read", targets: { unit: paper } },
          { action: "volume.restore", targets: { volume } },
          { action: "org.setBudget", targets: { org: world.org } },
          { action: "power.restart", targets: { unit: far } },
          { action: "unit.delete", targets: { unit: nowhere } },
          { action: "power.restart", targets: { scope: onPaper, unit: lobby } },
          { action: "power.restart", targets: { unit: paper, project: games } },
          { action: "member.remove", targets: { scope: onPaper, resource: lenaMembership } },
        ];
        const before = yield* world.published;
        const decided = (principal: Principal) =>
          Effect.map(authorizer.evaluate(principal, checks), ({ decisions }) => decisions);
        const answered = (principal: Principal) => Effect.map(decided(principal), statuses);
        const statuses = (decisions: ReadonlyArray<Access.CapabilityDecision>) =>
          decisions.map(({ extendUrl, status }) => (extendUrl === null ? status : "link"));

        const asAgent = yield* decided(agent);
        const [deny, allow] = ["deny", "allow"];
        assert.deepStrictEqual(statuses(asAgent), [
          allow,
          "link",
          deny,
          deny,
          deny,
          deny,
          deny,
          deny,
        ]);
        assert.deepStrictEqual(
          extension(asAgent[1]?.extendUrl)?.add,
          [right("backups.manage", onPaper), right("power.control", onPaper)],
          "each right where it is needed",
        );
        assert.deepStrictEqual(
          asAgent.slice(2).map(({ reason }) => reason),
          [
            "The token's owner lacks the rights for this.",
            ...Array.from({ length: 5 }, () => "The target does not exist."),
          ],
          "hidden, missing and conflicting targets read the same",
        );
        yield* answers(answered(lena), [allow, allow, deny, deny, deny, deny, deny, deny]);
        yield* answers(answered(world.admin), [allow, allow, allow, allow, deny, deny, deny, deny]);
        yield* answers(world.published, before);
      }),
    ),
  );

  it.effect("tells a viewer what they hold on the node, whom they see and until when", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const authorizer = yield* Authorizer;
        const authenticator = yield* Authenticator;
        const memberships = yield* Memberships;
        const tokens = yield* Tokens;
        const { agent, lena, lenaId } = yield* scene(world);
        const NODE = Access.NODE_SCOPE;
        const onNode = yield* memberships.grant(world.admin, {
          person: lenaId,
          scope: NODE,
          role: Access.NODE_ADMIN_ROLE_ID,
        });
        const outgrown = yield* TestAccess.agent(lena, [
          { scope: NODE, roleId: Access.NODE_ADMIN_ROLE_ID },
        ]);
        yield* memberships.remove(world.admin, onNode.id);
        const soon = DateTime.makeUnsafe((yield* Clock.currentTimeMillis) + 60 * 60 * 1000);
        const watcher = yield* tokens.mint(world.admin, {
          name: "watcher",
          grants: [{ scope: NODE, roleId: Access.NODE_VIEWER_ROLE_ID }],
          expiresAt: soon,
        });
        const session = yield* authenticator.login("lena", TestAccess.PASSWORD);
        const viewed = (principal: Principal) =>
          Effect.map(
            authorizer.read(principal, (viewer) =>
              Effect.succeed([viewer.node, viewer.organisationsSeen, viewer.expiresAt]),
            ),
            ({ value }) => value,
          );
        const hers = new Set([world.org]);
        const [adminHolds, adminSees] = yield* viewed(world.admin);
        assert.deepStrictEqual([adminHolds, adminSees], [Permissions.PERMISSION_IDS, "all"]);
        yield* answers(viewed(session.principal), [
          [],
          hers,
          DateTime.toEpochMillis(session.expiresAt),
        ]);
        yield* answers(viewed(agent), [[], hers, null]);
        yield* answers(viewed(outgrown), [[], hers, null], "within its owner's");
        yield* answers(viewed({ kind: "token", id: watcher.token.id }), [
          ["status.read", "node.read"],
          "all",
          DateTime.toEpochMillis(soon),
        ]);
      }),
    ),
  );
});
