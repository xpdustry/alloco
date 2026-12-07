/**
 * Access rules at the edges a mutation run found untested: a token reaches no further than its
 * owner, a read never asks, a session allowance that ended is not spent as an allow-once, and a
 * node is bootstrapped once, by one request, whatever its token table says.
 */
import { Access, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import { Memberships } from "./Memberships.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";

const VIEWER_ON = (org: Ids.OrgId): ReadonlyArray<Access.TokenGrant> => [
  { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
];

const restart = (principal: Principal, unit: Ids.UnitId, approval?: Ids.RequestId) =>
  Effect.flatMap(Authorizer, (authorizer) =>
    authorizer.run(
      principal,
      "power.restart",
      { unit },
      { note: "now" },
      () => Effect.succeed({ result: "ran" }),
      approval === undefined ? {} : { approval },
    ),
  );

const askedBy = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.flip(call), (error) =>
    error._tag === "ApprovalRequired" && "requestId" in error
      ? Effect.succeed(Ids.RequestId.make(String(error.requestId)))
      : Effect.die(error),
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

  it.effect("refuses a read a token would have to ask for, filing nothing", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { agent, lena, paper } = yield* scene(world);
        const authorizer = yield* Authorizer;
        const read = yield* TestAccess.refusal(
          authorizer.read(agent, (viewer) => viewer.require("power.restart", { unit: paper })),
        );
        assert.strictEqual(read, "Forbidden");
        const { value: pending } = yield* (yield* Tokens).requests(lena);
        assert.deepStrictEqual(pending, []);
      }),
    ),
  );

  it.effect("never spends a session allowance that ended as an allow-once", () =>
    TestAccess.world((world) =>
      Effect.gen(function* () {
        const { agent, lena, paper } = yield* scene(world);
        const tokens = yield* Tokens;
        const request = yield* askedBy(restart(agent, paper));
        yield* tokens.decide(lena, request, "allow_session");
        yield* TestClock.adjust("61 minutes");
        const retried = yield* TestAccess.refusal(restart(agent, paper, request));
        assert.strictEqual(retried, "Forbidden");
      }),
    ),
  );

  it.effect("calls a node with people set up, whatever its bootstrap code says", () =>
    TestAccess.world(() =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE bootstrap_tokens SET used_at = NULL`, { result: undefined }),
          ),
        );
        const authenticator = yield* Authenticator;
        const issued = yield* TestAccess.refusal(authenticator.createBootstrapToken);
        assert.strictEqual(issued, "BootstrapAlreadyCompleted");
      }),
    ),
  );
});
