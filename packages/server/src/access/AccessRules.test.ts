/**
 * Access rules at the edges a mutation run found untested: a token reaches no further than its
 * owner, a read beyond a token is refused as a call is, and a node is bootstrapped once, by one
 * request, whatever its token table says.
 */
import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import { Memberships } from "./MembershipService.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as TestAccess from "./TestAccess.ts";

const VIEWER_ON = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

const restart = (principal: Principal, unit: Ids.UnitId) =>
  Effect.flatMap(Authorizer, (authorizer) =>
    authorizer.run(principal, "power.restart", { unit }, () => Effect.succeed({ result: "ran" })),
  );

/** Lena owns the organisation; her agent only views it. */
const scene = Effect.fn("AccessRules.scene")(function* ({ admin, org }: TestAccess.World) {
  const games = yield* TestAccess.project(org, "games");
  const paper = yield* TestAccess.unit(games, "paper");
  const lena = yield* TestAccess.join(admin, "lena", Access.orgScope(org), Access.OWNER_ROLE_ID);
  const agent = yield* TestAccess.agent(lena.principal, VIEWER_ON(org));
  return { paper, lena: lena.principal, membership: lena.membership, agent };
});

layer(TestStore.platform, { buildPerTest: true })("access rules", (it) => {
  it.effect("conceals a place from a token whose owner no longer reaches it", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { agent, membership, paper } = yield* scene(world);
        const memberships = yield* Memberships;
        yield* memberships.remove(world.admin, membership.id);
        const authorizer = yield* Authorizer;
        const seen = yield* TestAccess.refusal(
          authorizer.read(agent, (viewer) => viewer.reached(Access.unitScope(paper))),
        );
        const refused = yield* TestAccess.refusal(restart(agent, paper));
        assert.deepStrictEqual([seen, refused], ["NotFound", "NotFound"]);
      }),
    ),
  );

  it.effect("refuses a read beyond a token as the call would be, with the same link", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { agent, paper } = yield* scene(world);
        const authorizer = yield* Authorizer;
        const read = yield* Effect.flip(
          authorizer.read(agent, (viewer) => viewer.require("power.restart", { unit: paper })),
        );
        const call = yield* Effect.flip(restart(agent, paper));
        assert.strictEqual(read._tag, "Forbidden");
        assert.deepStrictEqual(read, call);
      }),
    ),
  );

  it.effect("calls a node with people set up, whatever its bootstrap code says", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(sql`UPDATE bootstrap_token SET used_at = NULL`, { result: undefined }),
          ),
        );
        const authenticator = yield* Authenticator;
        const issued = yield* TestAccess.refusal(authenticator.createBootstrapToken);
        assert.strictEqual(issued, "BootstrapAlreadyCompleted");
      }),
    ),
  );
});
