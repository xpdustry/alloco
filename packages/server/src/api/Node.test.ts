import { Access, Catalog, VERSION } from "@alloco/contract";
import { assert, describe, layer } from "@effect/vitest";

import { NODE_IP, NODE_NAME } from "#catalog/TestCatalog.ts";
import * as TestStore from "#store/TestStore.ts";

import { answersProblem, bodyAs, inviteBob, mint, signIn, withSeed } from "./TestHttp.ts";

layer(TestStore.platform, { buildPerTest: true })("node identity", (it) => {
  describe("GET /api/node", () => {
    it.effect(
      "names the node and its public addresses to anyone signed in, a token too",
      withSeed(function* ({ send, cookie, second }) {
        yield* inviteBob(send, cookie, Access.unitScope(second.id));
        const bob = yield* signIn(send, "bob");
        const token = yield* mint(send, bob, [
          { scope: Access.unitScope(second.id), roleId: Access.VIEWER_ROLE_ID },
        ]);

        const expected = {
          name: NODE_NAME,
          addresses: [NODE_IP],
          version: VERSION,
          availableVersion: null,
        };
        for (const who of [{ cookie }, { cookie: bob }, { bearer: token.secret }]) {
          const { node } = yield* send("/api/node", who).pipe(bodyAs(Catalog.NodeIdentitySnapshot));
          assert.deepStrictEqual(node, expected);
        }
        yield* answersProblem(send("/api/node"), 401);
      }),
    );
  });
});
