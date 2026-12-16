/**
 * A disabled account is refused because it is disabled, not only because disabling it also
 * revokes its sessions and tokens: each credential's standing reads the person's state itself.
 */
import { Access } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { SqlClient } from "effect/sql";

import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { Authenticator } from "./Authenticator.ts";
import { Authorizer } from "./Authorizer.ts";
import type { Principal } from "./PrincipalLoader.ts";
import * as TestAccess from "./TestAccess.ts";
import { Tokens } from "./Tokens.ts";

layer(TestStore.platform, { buildPerTest: true })("access/Disabled", (it) => {
  it.effect("refuses a disabled person's live session and token, with neither revoked", () =>
    TestAccess.world(({ admin, org }) =>
      Effect.gen(function* () {
        const authenticator = yield* Authenticator;
        const tokens = yield* Tokens;
        const authorizer = yield* Authorizer;
        const commits = yield* CommitCoordinator;
        const { person } = yield* TestAccess.join(
          admin,
          "kim",
          Access.orgScope(org),
          Access.VIEWER_ROLE_ID,
        );
        const session = yield* authenticator.login("kim", TestAccess.PASSWORD);
        const minted = yield* tokens.mint(session.principal, {
          expiresAt: null,
          name: "agent",
          grants: [{ scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID }],
        });
        const bearer = Redacted.make(minted.secret);
        const agent: Principal = { kind: "token", id: minted.token.id };
        const read = (principal: Principal) => authorizer.read(principal, () => Effect.void);
        const before = yield* Effect.all(
          [
            Effect.exit(authenticator.authenticateCookie(session.secret)),
            Effect.exit(authenticator.authenticateBearer(bearer)),
            Effect.exit(read(session.principal)),
            Effect.exit(read(agent)),
          ],
          { concurrency: 1 },
        );
        yield* commits.commit(
          Effect.as(
            Effect.orDie(
              SqlClient.SqlClient.use(
                (sql) => sql`UPDATE person SET disabled_at = 1 WHERE id = ${person.id}`,
              ),
            ),
            { result: undefined },
          ),
        );
        const after = yield* Effect.all(
          [
            TestAccess.refusal(authenticator.authenticateCookie(session.secret)),
            TestAccess.refusal(authenticator.authenticateBearer(bearer)),
            TestAccess.refusal(read(session.principal)),
            TestAccess.refusal(read(agent)),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(
          before.map((exit) => exit._tag),
          ["Success", "Success", "Success", "Success"],
        );
        assert.deepStrictEqual(after, [
          "Unauthenticated",
          "Unauthenticated",
          "Unauthenticated",
          "Unauthenticated",
        ]);
      }),
    ),
  );
});
